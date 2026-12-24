#!/usr/bin/env node
'use strict';

// Fetch recent weight measurements from the Withings web journal and post
// them to health-gas. Login uses the email temporary-code flow: when the
// saved session has expired, this script requests a code and retrieves it
// through gmail-gas (action "login_code"). No password is used.
//
// Config (default ~/.config/playwright-withings/config.json, mode 600):
// {
//   "email": "you@example.com",
//   "loginCodeUrl": "https://script.google.com/macros/s/.../exec",
//   "loginCodeToken": "...",
//   "healthGasUrl": "https://script.google.com/macros/s/.../exec",
//   "healthGasToken": "...",
//   "days": 7
// }
//
// Usage: node withings.js [--days N] [--dry-run] [--debug-structure]

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { parseMeasurementText } = require('./lib/parse');

const JOURNAL_URL = 'https://app.withings.com/';
// Match criteria for the login code mail, passed to the generic
// gmail-gas login_code endpoint (which knows nothing about Withings).
const LOGIN_CODE_SENDER = 'community@email-ws.withings.com';
const LOGIN_CODE_SUBJECT = 'Here is your temporary login code';
const LOGIN_CODE_PHRASE = 'Or copy/paste this temporary login code:';
const DEFAULT_CONFIG_DIR = path.join(os.homedir(), '.config', 'playwright-withings');

// Timestamped, secret-free progress log. The wrapper redirects stdout and
// stderr into the log file, so these lines show which login path a run took
// (saved session reused, or a temporary code requested) and when. Event
// names are fixed strings only: never log the email address, the code,
// tokens, cookies, or health data here.
function logEvent(event) {
  console.log(`${new Date().toISOString()} withings: ${event}`);
}

function parseArgs(argv) {
  const args = { dryRun: false, debugStructure: false, days: null };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--dry-run') args.dryRun = true;
    else if (argv[i] === '--debug-structure') args.debugStructure = true;
    else if (argv[i] === '--days') args.days = Number(argv[++i]);
    else throw new Error(`unknown argument: ${argv[i]}`);
  }
  if (args.days !== null && (!Number.isFinite(args.days) || args.days <= 0)) {
    throw new Error('--days must be a positive number');
  }
  return args;
}

function loadConfig() {
  const configPath = process.env.WITHINGS_CONFIG
    || path.join(DEFAULT_CONFIG_DIR, 'config.json');
  const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  for (const key of ['email', 'loginCodeUrl', 'loginCodeToken', 'healthGasUrl', 'healthGasToken']) {
    if (!config[key] || typeof config[key] !== 'string') {
      throw new Error(`config is missing ${key}`);
    }
  }
  config.statePath = config.statePath || path.join(path.dirname(configPath), 'auth.json');
  return config;
}

async function postJson(url, body) {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'text/plain;charset=UTF-8' },
    body: JSON.stringify(body),
    redirect: 'follow',
  });
  const text = await res.text();
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(`non-JSON response (HTTP ${res.status})`);
  }
}

const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

async function fetchLoginCode(config, sinceIso) {
  const deadline = Date.now() + 120 * 1000;
  while (Date.now() < deadline) {
    const result = await postJson(config.loginCodeUrl, {
      action: 'login_code',
      token: config.loginCodeToken,
      since: sinceIso,
      recipient: config.email,
      sender: LOGIN_CODE_SENDER,
      subject: LOGIN_CODE_SUBJECT,
      codePhrase: LOGIN_CODE_PHRASE,
    });
    if (result && result.ok && typeof result.code === 'string' && result.code) {
      return result.code;
    }
    await sleep(5000);
  }
  throw new Error('login code was not delivered via gmail-gas within 120s');
}

async function dismissCookieBanner(page) {
  // The banner overlays the journal and intercepts clicks on measurement
  // cards. A DOM click works where a locator click times out.
  const dismissed = await page.evaluate(() => {
    const button = document.querySelector('button.accept-selection, button.accept-all');
    if (button) {
      button.click();
      return true;
    }
    return false;
  }).catch(() => false);
  if (dismissed) {
    await page.waitForTimeout(800);
    return;
  }
  for (const name of ['選択したものに同意する', 'Accept selected', 'Accept all']) {
    const button = page.getByRole('button', { name, exact: false });
    if (await button.count()) {
      await button.first().click({ timeout: 3000 }).catch(() => {});
      await page.waitForTimeout(500);
      return;
    }
  }
}

function isLoginPage(url) {
  return url.hostname === 'account.withings.com';
}

async function login(page, config) {
  await dismissCookieBanner(page);
  const emailInput = page.locator('input[name="email"]');
  await emailInput.waitFor({ state: 'visible', timeout: 30000 });
  // Slightly in the past to tolerate clock skew between this host and GAS.
  const sinceIso = new Date(Date.now() - 5000).toISOString();
  await emailInput.fill(config.email);
  // Bracket the code request so a code mail's arrival time can be matched
  // against this run: it should fall between these two lines.
  logEvent('login_code_request_started');
  await page.getByRole('button', { name: /次へ|Next/ }).first().click();

  const codeInput = page.locator('input[name="code"]');
  await codeInput.waitFor({ state: 'visible', timeout: 30000 });
  logEvent('login_code_request_submitted');
  const code = await fetchLoginCode(config, sinceIso);
  logEvent('login_code_received');
  await dismissCookieBanner(page);
  await codeInput.fill(code);
  await page.getByRole('button', { name: /次へ|Next/ }).first().click();

  await page.waitForURL(
    (url) => url.hostname === 'app.withings.com' || url.hostname === 'healthmate.withings.com',
    { timeout: 30000 },
  );
  logEvent('login_completed');
}

async function collectDetailUrls(page) {
  // Journal measurement cards are clickable divs (.item.weight), not links:
  // clicking one navigates to /<user>/weight/graph/details/measure/<id>.
  // Scroll to load older groups, then click each card in turn and record
  // the detail URL it lands on.
  const timelineUrl = page.url();
  await dismissCookieBanner(page);
  let cardCount = 0;
  for (let round = 0; round < 6; round += 1) {
    cardCount = await page.evaluate(
      () => document.querySelectorAll('.item.weight').length,
    );
    const before = await page.evaluate(() => document.body.scrollHeight);
    await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
    await page.waitForTimeout(1200);
    const after = await page.evaluate(() => document.body.scrollHeight);
    if (after === before && round >= 1) break;
  }
  cardCount = await page.evaluate(
    () => document.querySelectorAll('.item.weight').length,
  );

  const urls = new Set();
  for (let i = 0; i < Math.min(cardCount, 60); i += 1) {
    if (!page.url().includes('/timeline')) {
      await page.goto(timelineUrl, { waitUntil: 'domcontentloaded', timeout: 60000 });
      await page.waitForTimeout(2500);
      await dismissCookieBanner(page);
      await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
      await page.waitForTimeout(800);
    }
    const clicked = await page.evaluate((index) => {
      const cards = document.querySelectorAll('.item.weight');
      if (index >= cards.length) return false;
      cards[index].scrollIntoView();
      cards[index].click();
      return true;
    }, i);
    if (!clicked) break;
    const landed = await page.waitForURL(
      (url) => url.pathname.includes('/weight/graph/details/measure/'),
      { timeout: 10000 },
    ).then(() => true).catch(() => false);
    if (landed) urls.add(page.url());
  }
  return [...urls];
}

function redactPath(url) {
  try {
    const u = new URL(url);
    return u.hostname + u.pathname.replace(/\d+/g, ':id');
  } catch {
    return '';
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const config = loadConfig();
  const days = args.days || config.days || 7;

  // Required lazily so unit tests for the parser do not need Playwright.
  const { chromium } = require('playwright');
  const browser = await chromium.launch({ headless: true });
  try {
    const contextOptions = { locale: 'ja-JP', timezoneId: 'Asia/Tokyo' };
    if (fs.existsSync(config.statePath)) {
      contextOptions.storageState = config.statePath;
    }
    const context = await browser.newContext(contextOptions);
    const page = await context.newPage();

    await page.goto(JOURNAL_URL, { waitUntil: 'domcontentloaded', timeout: 60000 });
    await page.waitForTimeout(4000);

    if (isLoginPage(new URL(page.url()))) {
      logEvent('login_required');
      await login(page, config);
      await page.waitForTimeout(4000);
    } else {
      logEvent('session_reused');
    }

    fs.mkdirSync(path.dirname(config.statePath), { recursive: true, mode: 0o700 });
    await context.storageState({ path: config.statePath });
    fs.chmodSync(config.statePath, 0o600);
    logEvent('session_saved');

    const detailUrls = await collectDetailUrls(page);
    if (args.debugStructure) {
      const text = await page.evaluate(() => document.body.innerText.slice(0, 4000));
      console.error(JSON.stringify({
        page: redactPath(page.url()),
        detailLinks: detailUrls.map(redactPath),
        text,
      }, null, 2));
    }
    if (detailUrls.length === 0) {
      throw new Error(`no weight measurement links found on ${redactPath(page.url())}`);
    }

    const cutoff = Date.now() - days * 24 * 60 * 60 * 1000;
    const byMeasuredAt = new Map();
    let parsedCount = 0;
    let latestParsedAt = null;
    for (const url of detailUrls.slice(0, 60)) {
      await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 60000 });
      await page.waitForTimeout(2500);
      const text = await page.evaluate(() => document.body.innerText);
      if (args.debugStructure) {
        console.error(JSON.stringify({ detail: redactPath(url), text: text.slice(0, 4000) }, null, 2));
      }
      const measurement = parseMeasurementText(text);
      if (!measurement) continue;
      parsedCount += 1;
      if (!latestParsedAt || measurement.measured_at > latestParsedAt) {
        latestParsedAt = measurement.measured_at;
      }
      if (Date.parse(measurement.measured_at) < cutoff) continue;
      byMeasuredAt.set(measurement.measured_at, measurement);
    }

    const measurements = [...byMeasuredAt.values()]
      .sort((a, b) => a.measured_at.localeCompare(b.measured_at));
    if (measurements.length === 0) {
      if (parsedCount === 0) {
        throw new Error('no measurements could be parsed from the journal');
      }
      // Measurements exist but all are older than the window (e.g. no
      // weigh-in for over a week). That is not a failure: report ok with
      // zero fetched so no failure notification is sent.
      console.log(JSON.stringify({
        ok: true,
        fetched: 0,
        latest: latestParsedAt,
        note: `no measurements within the last ${days} days`,
      }));
      return;
    }

    if (args.dryRun) {
      console.log(JSON.stringify({ ok: true, dryRun: true, measurements }, null, 2));
      return;
    }

    const result = await postJson(config.healthGasUrl, {
      action: 'withings_measurements',
      token: config.healthGasToken,
      measurements,
    });
    if (!result || result.ok !== true) {
      throw new Error(`health-gas rejected the measurements: ${JSON.stringify(result)}`);
    }
    console.log(JSON.stringify({
      ok: true,
      fetched: measurements.length,
      latest: measurements[measurements.length - 1].measured_at,
      result,
    }));
  } finally {
    await browser.close();
  }
}

main().catch((error) => {
  console.error(
    `${new Date().toISOString()} withings: error: `
    + `${error && error.message ? error.message : String(error)}`,
  );
  process.exit(1);
});
