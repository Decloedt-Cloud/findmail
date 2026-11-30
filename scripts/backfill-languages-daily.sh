#!/bin/sh
# Fill stored channels. The source is the one chosen in Settings.
# With the YouTube API, the run stops once units recorded for the current quota
# day reach the day's budget, including units matching already used.
# Saturday and Sunday allow 9000. Monday through Friday allow 5000.
# With Invidious, that budget is ignored and the loop continues until none are left.
# The optional argument is the size of each pass, from 1 to 200. It does not cap
# the day: the loop starts another pass until none are left.
# YouTube resets the quota at midnight Pacific. A later run the same day sees
# that total and stops.
#
# The server clock is UTC. This job runs at 08:10 UTC, ten minutes after midnight
# Pacific in winter, so the weekday below is the quota day:
#
#   10 8 * * * cd /var/www/findmail && /bin/sh scripts/backfill-languages-daily.sh >> /var/log/findmail-language-backfill.log 2>&1
set -eu
cd "$(dirname "$0")/.."
lot=${1:-200}
case $lot in
  ''|*[!0-9]*)
    printf 'The lot is a number from 1 to 200.\n' >&2
    exit 1
    ;;
esac
if [ "$lot" -lt 1 ] || [ "$lot" -gt 200 ]; then
  printf 'The lot is a number from 1 to 200.\n' >&2
  exit 1
fi
printf 'backfill lot: %s\n' "$lot"
# 1 = Monday … 7 = Sunday.
day=$(date +%u)
if [ "$day" -ge 6 ]; then
  budget=9000
else
  budget=5000
fi
printf 'backfill budget: %s\n' "$budget"

lot_log=$(mktemp)
child=
cleanup() {
  if [ -n "$child" ]; then
    kill "$child" 2>/dev/null || true
  fi
  rm -f "$lot_log"
}
trap cleanup EXIT INT TERM

while true; do
  printf 'starting lot of %s\n' "$lot"
  : > "$lot_log"
  set +e
  docker compose exec -T -e YOUTUBE_BACKFILL_QUOTA="$budget" web npm run db:backfill-languages -- "$lot" > "$lot_log" 2>&1 &
  child=$!
  tail -n +1 -f "$lot_log" --pid "$child"
  wait "$child"
  status=$?
  child=
  set -e
  if [ "$status" -ne 0 ]; then
    exit "$status"
  fi
  if grep -q "stopped: YouTube quota" "$lot_log"; then
    exit 0
  fi
  if grep -q "remaining: 0" "$lot_log"; then
    exit 0
  fi
  if grep -q "reading 0 of" "$lot_log"; then
    exit 0
  fi
done
