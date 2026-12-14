#!/bin/sh
# Fill stored channels. The source is the one chosen in Settings.
# With the YouTube API, the run stops once units recorded for the current quota
# day reach the day's budget, including units matching already used.
# No weekday cap: the run may use the whole daily budget (`YOUTUBE_DAILY_QUOTA`,
# 10000 by default, the free tier of a Google project). Set `YOUTUBE_BACKFILL_QUOTA`
# in the environment to keep a reserve for interactive searches and matches —
# the pass-through below only forwards it when it is already set.
# With Invidious, that budget is ignored and the loop continues until none are left.
# The optional argument is the size of each pass, from 1 to 200. It does not cap
# the day: the loop starts another pass until none are left.
# YouTube resets the quota at midnight Pacific. A later run the same day sees
# that total and stops.
#
# The server clock is UTC. This job runs at 08:10 UTC, ten minutes after midnight
# Pacific, so the day below is the quota day:
#
#   10 8 * * * cd /var/www/findmail && /bin/sh scripts/backfill-languages-daily.sh >> /var/log/findmail-language-backfill.log 2>&1
set -eu
cd "$(dirname "$0")/.."

# One run at a time. The loop below can outlive the day (a backlog of thousands
# of channels takes hours per lot), so without a lock today's cron starts a
# second run beside yesterday's and both read the same channels in the same
# order, doubling the requests on the catalog source. The second start exits
# before touching the queue.
exec 9>/var/lock/findmail-language-backfill.lock
if ! flock -n 9; then
  printf 'backfill already running, skipping this start\n'
  exit 0
fi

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
# Only forward a cap the operator set. Unset means the full daily budget.
cap=${YOUTUBE_BACKFILL_QUOTA:-}
if [ -n "$cap" ]; then
  printf 'backfill budget: %s units\n' "$cap"
else
  printf 'backfill budget: the full daily quota\n'
fi

lot_log=$(mktemp)
child=
cleanup() {
  if [ -n "$child" ]; then
    kill "$child" 2>/dev/null || true
  fi
  rm -f "$lot_log"
}
trap cleanup EXIT INT TERM

killed_lots=0
while true; do
  printf 'starting lot of %s\n' "$lot"
  : > "$lot_log"
  set +e
  # shellcheck disable=SC2086 # deliberate word splitting: an unset cap adds no flag
  docker compose exec -T ${cap:+-e YOUTUBE_BACKFILL_QUOTA=$cap} web npm run db:backfill-languages -- "$lot" > "$lot_log" 2>&1 &
  child=$!
  tail -n +1 -f "$lot_log" --pid "$child"
  wait "$child"
  status=$?
  child=
  set -e
  if [ "$status" -ne 0 ]; then
    # 137 / 143 = SIGKILL / SIGTERM: the container was recreated by a deploy
    # or restarted, not the lot itself failing. Resume instead of ending the
    # whole backlog on a transient kill. A bounded number of retries keeps a
    # genuinely broken container from looping forever.
    if [ "$status" -eq 137 ] || [ "$status" -eq 143 ]; then
      killed_lots=$((killed_lots + 1))
      if [ "$killed_lots" -le 5 ]; then
        printf 'lot interrupted (exit %s), retrying in 15s\n' "$status"
        sleep 15
        continue
      fi
      printf 'lot interrupted (exit %s) five times, stopping\n' "$status"
    fi
    printf 'lot failed (exit %s), stopping\n' "$status"
    exit "$status"
  fi
  killed_lots=0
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
