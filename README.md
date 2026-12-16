# playwright-withings

Fetches recent weight measurements from the Withings web journal
(app.withings.com) with Playwright and posts them to health-gas, which
stores them in the `body_composition` sheet. The journal shows
component masses (fat / lean / water / bone / muscle) as a percentage
of body weight; the parser converts them to kg and also records the
fat-mass percentage as `body_fat_percent`.

The official Withings API requires a Withings+ subscription for data
sharing on accounts created after 2026-10-12, so this uses the logged-in
web journal instead. Run it at most once a day.

## Login

The journal login uses an email temporary code (no password). The script
keeps the browser session in `~/.config/playwright-withings/auth.json`
(mode 600). When the session has expired, it requests a new code and
retrieves it through the generic gmail-gas login code endpoint
(`action: "login_code"`), passing the Withings code mail's sender,
subject, and code phrase as match criteria.

## Logging

Each run logs timestamped, secret-free events (ISO 8601, UTC) so the login
path can be checked afterwards in the wrapper's log file:

- `session_reused`: the saved session was accepted, no code was requested.
- `login_required`: the session had expired and login started.
- `login_code_request_started` / `login_code_request_submitted`: the
  temporary-code request was sent to Withings. A code mail belonging to
  this run arrives between these two lines (or just after the second).
- `login_code_received`: the code was retrieved through gmail-gas.
- `login_completed`: login finished and the journal was reached.
- `session_saved`: the browser session was written back to `auth.json`.

The email address, the code itself, tokens, cookies, and health data are
never logged.

## Config

Create `~/.config/playwright-withings/config.json` (mode 600) from
`config.example.json`:

- `email`: Withings account email
- `loginCodeUrl` / `loginCodeToken`: gmail-gas endpoint and the dedicated
  `LOGIN_CODE_TOKEN` value
- `healthGasUrl` / `healthGasToken`: health-gas endpoint and the dedicated
  `WITHINGS_INGEST_TOKEN` value
- `days`: how many days of measurements to fetch (default 7)

## Run

On the home server this is run once a day from cron through the
`playwright-withings.sh` wrapper in dotfiles `.bin/`, which installs
dependencies into a cache directory, logs to `~/.playwright-withings.log`,
and mails `~/.config/playwright-withings/notify-to` on failure.

```bash
~/.bin/playwright-withings.sh            # fetch and post to health-gas
~/.bin/playwright-withings.sh --dry-run  # print measurements, post nothing
```

## Tests

Parser tests live in `.test/playwright-withings_test.bats` (Bats).
