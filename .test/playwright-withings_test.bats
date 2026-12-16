#!/usr/bin/env bats

setup() {
  script_dir="$(cd "$BATS_TEST_DIRNAME/.." && pwd)"
}

@test "parses an English detail page with placeholders" {
  run node -e '
    const { parseMeasurementText } = require(process.argv[1] + "/lib/parse");
    const text = [
      "Weight",
      "Jan 2, 2026 at 7:30 AM",
      "80.5 kg",
      "BMI 28.1",
      "Fat mass --",
      "Visceral fat --",
      "Lean mass --",
      "Water mass --",
      "Bone mass --",
      "Muscle mass --",
    ].join("\n");
    console.log(JSON.stringify(parseMeasurementText(text)));
  ' "$script_dir"
  [ "$status" -eq 0 ]
  [[ "$output" == *'"measured_at":"2026-01-02T07:30:00+09:00"'* ]]
  [[ "$output" == *'"weight_kg":80.5'* ]]
  [[ "$output" == *'"bmi":28.1'* ]]
  [[ "$output" != *'fat_mass_kg'* ]]
}

@test "parses full body composition" {
  run node -e '
    const { parseMeasurementText } = require(process.argv[1] + "/lib/parse");
    const text = [
      "Weight 80.0 kg",
      "BMI 28.0",
      "Body fat 25.0 %",
      "Fat mass 20.0 kg",
      "Visceral fat 12",
      "Lean mass 60.0 kg",
      "Water mass 44.0 kg",
      "Bone mass 3.0 kg",
      "Muscle mass 57.0 kg",
      "Heart rate 62 bpm",
      "December 6, 2026 7:05 AM",
    ].join("\n");
    console.log(JSON.stringify(parseMeasurementText(text)));
  ' "$script_dir"
  [ "$status" -eq 0 ]
  [[ "$output" == *'"body_fat_percent":25'* ]]
  [[ "$output" == *'"fat_mass_kg":20'* ]]
  [[ "$output" == *'"visceral_fat_level":12'* ]]
  [[ "$output" == *'"muscle_mass_kg":57'* ]]
  [[ "$output" == *'"heart_rate_bpm":62'* ]]
}

@test "parses the detail page day-first date format" {
  run node -e '
    const { parseMeasurementText } = require(process.argv[1] + "/lib/parse");
    const text = [
      "Measurement Details",
      "2 Jan 2026 19:30",
      "WEIGHT",
      "80.5",
      "kg",
      "BMI",
      "28.1",
      "FAT MASS",
      "--",
      "%",
    ].join("\n");
    console.log(JSON.stringify(parseMeasurementText(text)));
  ' "$script_dir"
  [ "$status" -eq 0 ]
  [[ "$output" == *'"measured_at":"2026-01-02T19:30:00+09:00"'* ]]
  [[ "$output" == *'"weight_kg":80.5'* ]]
  [[ "$output" == *'"bmi":28.1'* ]]
}

@test "returns null without a timestamp or weight" {
  run node -e '
    const { parseMeasurementText } = require(process.argv[1] + "/lib/parse");
    console.log(parseMeasurementText("Weight 80 kg"));
    console.log(parseMeasurementText("Jan 2, 2026 at 7:30 AM"));
  ' "$script_dir"
  [ "$status" -eq 0 ]
  [ "$output" = $'null\nnull' ]
}

@test "main script is valid node" {
  run node --check "$script_dir/withings.js"
  [ "$status" -eq 0 ]
}

@test "parses component masses shown as percentages" {
  run node -e '
    const { parseMeasurementText } = require(process.argv[1] + "/lib/parse");
    const text = [
      "Weight",
      "80.0",
      "kg",
      "BMI",
      "28.0",
      "Fat mass",
      "25.0",
      "%",
      "Visceral Fat",
      "--",
      "Lean mass",
      "75.0",
      "%",
      "Water mass",
      "55.0",
      "%",
      "Bone mass",
      "4.0",
      "%",
      "Muscle mass",
      "70.0",
      "%",
      "2 Jan 2026 19:30",
    ].join("\n");
    console.log(JSON.stringify(parseMeasurementText(text)));
  ' "$script_dir"
  [ "$status" -eq 0 ]
  [[ "$output" == *'"weight_kg":80'* ]]
  [[ "$output" == *'"body_fat_percent":25'* ]]
  [[ "$output" == *'"fat_mass_kg":20'* ]]
  [[ "$output" == *'"lean_mass_kg":60'* ]]
  [[ "$output" == *'"body_water_kg":44'* ]]
  [[ "$output" == *'"bone_mass_kg":3.2'* ]]
  [[ "$output" == *'"muscle_mass_kg":56'* ]]
  [[ "$output" != *'visceral_fat_level'* ]]
}

@test "login path events are logged" {
  for event in session_reused login_required \
      login_code_request_started login_code_request_submitted \
      login_code_received login_completed session_saved; do
    run grep -F "logEvent('$event');" "$script_dir/withings.js"
    [ "$status" -eq 0 ]
  done
}

@test "log events carry only fixed event names" {
  # Every logEvent call must pass a fixed event name and nothing else, so
  # no email address, code, token, or health data can reach the log.
  run grep -Ec "logEvent\\('[a-z_]+'\\);" "$script_dir/withings.js"
  [ "$status" -eq 0 ]
  [ "$output" -eq 7 ]
  run grep -Ec '^[[:space:]]*logEvent\(' "$script_dir/withings.js"
  [ "$status" -eq 0 ]
  [ "$output" -eq 7 ]
}
