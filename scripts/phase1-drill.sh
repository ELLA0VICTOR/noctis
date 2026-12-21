#!/usr/bin/env bash
set -uo pipefail

id=${1:-phase1-drill}
if [[ ! "$id" =~ ^[a-zA-Z0-9][a-zA-Z0-9_-]{0,60}$ ]]; then exit 2; fi
log="runs/$id/$id.jsonl"
pid_record=".noctis/runs/$id/pid"
if [[ -e "$log" || -e ".noctis/runs/$id" ]]; then
  echo 'Choose a fresh drill ID.' >&2
  exit 1
fi
mkdir -p .noctis
# flock --no-fork execs Node in place, so $! is the actual lock-owning workflow PID.
flock -n -F .noctis/runner.lock node "$PWD/src/cli.ts" --noctis-lock-held drill "$id" &
drill=$!
for attempt in {1..450}; do
  if [[ -s "$log" && -s "$pid_record" ]] && node --input-type=module - "$drill" "$id" "$pid_record" "$log" <<'EOF'
import { readFileSync } from 'node:fs';
const [, , child, id, pidPath, logPath] = process.argv;
const pid = JSON.parse(readFileSync(pidPath, 'utf8'));
const events = readFileSync(logPath, 'utf8').trimEnd().split('\n');
const valid = pid.pid === Number(child) && pid.id === id && events.some((line) => line.includes('"kind":"drill.pause"'));
process.exitCode = valid ? 0 : 1;
EOF
  then
    node src/cli.ts kill "$id" || exit "$?"
    wait "$drill"
    if [[ "$?" != 137 ]]; then echo 'Drill did not exit from SIGKILL.' >&2; exit 1; fi
    node src/cli.ts resume "$id" && node src/cli.ts status "$id" && node src/cli.ts report "$id"
    exit "$?"
  fi
  if ! kill -0 "$drill" 2>/dev/null; then
    wait "$drill"
    result=$?
    echo "Drill exited ($result) before its kill point." >&2
    exit 1
  fi
  sleep 2
done
echo 'Drill pause wait expired; the workflow may still be active.' >&2
exit 1
