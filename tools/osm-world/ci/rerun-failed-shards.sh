#!/usr/bin/env bash
# tools/osm-world/ci/rerun-failed-shards.sh — re-run a failed world-rebuild run's shard
# jobs on fresh runners, one attempt per call. Driven by world-rebuild-retry.yml.
#
# Why: Geofabrik refuses connections from some GitHub runners for hours at a time
# (curl: (7) Failed to connect to download.geofabrik.de port 443). The 2026-12-04
# rebuild lost 23 shard jobs that way, and its fresh run 21. Re-running the failed jobs
# moves them to new runners, which cleared nearly all of them each time (24 → 2,
# 21 → 2 → 0); the in-job retry, on the same blocked runner, almost never does.
#
#   rerun-failed-shards.sh --run-id ID [--attempt N] [--max-attempts 4] [--dry-run]
#
# --attempt is the run attempt this call owns (default: the run's current one):
#   1. Wait for the run to complete (a no-op on `workflow_run`). Past --max-wait,
#      hand over to a fresh watcher for the same attempt, since a job lives 6 h.
#   2. Stand down, exit 0, if the run succeeded or was cancelled, or has moved past
#      attempt N: someone re-ran it by hand, and they are in charge now.
#   3. Stop, exit 1, if a failed job is not a shard build (merge, admin, transit or a
#      setup job, where a moved URL fails check-shard-urls.py: a re-run cannot fix
#      those), or attempt N is the last allowed. Exit 1 means a person is needed.
#   4. Cool down, check nobody acted meanwhile, `gh run rerun --failed` (which also
#      re-runs the jobs those failures skipped, e.g. the merge), and dispatch
#      world-rebuild-retry.yml to watch attempt N+1.
#
# --dry-run reads everything and changes nothing: no cool-down, no re-run, no dispatch.
# Needs gh and jq; GH_REPO=owner/repo; GH_TOKEN with actions:write (read is enough
# for --dry-run). Bash 3.2-safe, so it runs on a Mac as well as a runner.
set -euo pipefail

RUN_ID=""
ATTEMPT=""
MAX_ATTEMPTS=4
DRY_RUN=0
COOLDOWN="${COOLDOWN_SECONDS:-600}"     # a guess: let Geofabrik's limiter settle
POLL="${POLL_SECONDS:-300}"
MAX_WAIT="${MAX_WAIT_SECONDS:-18000}"   # 5 h, under the watcher job's own timeout
WATCHER="${WATCHER_WORKFLOW:-world-rebuild-retry.yml}"
WATCHER_REF="${WATCHER_REF:-main}"
REBUILD_PATH=".github/workflows/world-rebuild.yml"
# Shard build jobs as the jobs API names them under world-rebuild's reusable calls.
SHARD_JOB_RE='^(feature|density)-shards / build \('

usage() {
  echo "usage: $0 --run-id ID [--attempt N] [--max-attempts N] [--dry-run]" >&2
  exit 2
}

while [ $# -gt 0 ]; do
  case "$1" in
    --run-id) RUN_ID="${2:-}"; shift 2 ;;
    --attempt) ATTEMPT="${2:-}"; shift 2 ;;
    --max-attempts) MAX_ATTEMPTS="${2:-}"; shift 2 ;;
    --dry-run) DRY_RUN=1; shift ;;
    *) usage ;;
  esac
done
[[ "$RUN_ID" =~ ^[0-9]+$ ]] || usage
[ -z "$ATTEMPT" ] || [[ "$ATTEMPT" =~ ^[1-9][0-9]*$ ]] || usage
[[ "$MAX_ATTEMPTS" =~ ^[1-9][0-9]*$ ]] || usage
: "${GH_REPO:?set GH_REPO=owner/repo}"

note() {  # level message: an annotation under Actions, stderr elsewhere
  if [ "${GITHUB_ACTIONS:-}" = "true" ]; then echo "::$1::$2"; else echo "$1: $2" >&2; fi
}
summary() {
  echo "$*"
  if [ -n "${GITHUB_STEP_SUMMARY:-}" ]; then echo "- $*" >> "$GITHUB_STEP_SUMMARY"; fi
}

# gh api with retries: the jobs endpoint of a ~250-job run returns 502 often enough
# (seen repeatedly on 2026-12-04/05) that one bad response must not end the chain.
api() {
  local i out
  for i in 1 2 3 4 5; do
    if out="$(gh api "$@")"; then printf '%s\n' "$out"; return 0; fi
    echo "gh api $* failed ($i/5)" >&2
    sleep $((i * 20))
  done
  return 1
}

STATUS="" CONCLUSION="" RUN_ATTEMPT=""
read_run() {
  local json path
  json="$(api "repos/$GH_REPO/actions/runs/$RUN_ID")"
  path="$(jq -r '.path' <<<"$json")"
  if [ "$path" != "$REBUILD_PATH" ]; then
    note error "run $RUN_ID is $path, not $REBUILD_PATH; refusing to touch it"
    exit 1
  fi
  STATUS="$(jq -r '.status' <<<"$json")"
  CONCLUSION="$(jq -r '.conclusion // ""' <<<"$json")"
  RUN_ATTEMPT="$(jq -r '.run_attempt' <<<"$json")"
}

dispatch_watcher() {  # attempt-to-watch
  if [ "$DRY_RUN" -eq 1 ]; then
    summary "dry run: would dispatch $WATCHER on $WATCHER_REF to watch attempt $1"
    return 0
  fi
  if ! gh workflow run "$WATCHER" --ref "$WATCHER_REF" \
      -f run_id="$RUN_ID" -f attempt="$1"; then
    note error "could not dispatch $WATCHER to watch attempt $1 of run $RUN_ID; nothing will retry it again"
    exit 1
  fi
}

read_run
if [ -z "$ATTEMPT" ]; then ATTEMPT="$RUN_ATTEMPT"; fi
if [ "$RUN_ATTEMPT" -lt "$ATTEMPT" ]; then
  note error "run $RUN_ID is on attempt $RUN_ATTEMPT, before the attempt $ATTEMPT this watcher was given"
  exit 1
fi

# 1. Wait for attempt $ATTEMPT to finish.
started=$SECONDS
while :; do
  if [ "$RUN_ATTEMPT" -gt "$ATTEMPT" ]; then
    summary "run $RUN_ID moved on to attempt $RUN_ATTEMPT without this watcher; standing down"
    exit 0
  fi
  [ "$STATUS" = "completed" ] && break
  if [ $((SECONDS - started)) -ge "$MAX_WAIT" ]; then
    summary "attempt $ATTEMPT of run $RUN_ID still $STATUS after $((MAX_WAIT / 60)) min; handing over to a fresh watcher"
    dispatch_watcher "$ATTEMPT"
    exit 0
  fi
  sleep "$POLL"
  read_run
done

# 2. Nothing to do?
case "$CONCLUSION" in
  success)
    if [ "$ATTEMPT" -gt 1 ]; then
      summary "run $RUN_ID succeeded on attempt $ATTEMPT"
    else
      summary "run $RUN_ID succeeded"
    fi
    exit 0 ;;
  cancelled|skipped|neutral)
    summary "run $RUN_ID attempt $ATTEMPT ended $CONCLUSION; not retrying a run a person stopped"
    exit 0 ;;
esac

# 3. Retryable? A timed-out job reads "cancelled" here (canada, 2026-12-04), and
#    `gh run rerun --failed` re-runs it, so it counts as a failure.
failed="$(api --paginate "repos/$GH_REPO/actions/runs/$RUN_ID/jobs?per_page=30&filter=latest" \
  | jq -r '.jobs[] | select(.conclusion == "failure" or .conclusion == "cancelled"
                            or .conclusion == "timed_out") | .name' | sort)"
if [ -z "$failed" ]; then
  note error "run $RUN_ID attempt $ATTEMPT ended $CONCLUSION with no failed job to re-run"
  exit 1
fi
n_failed="$(grep -c . <<<"$failed")"
others="$(grep -Ev "$SHARD_JOB_RE" <<<"$failed" || true)"
if [ -n "$others" ]; then
  note error "run $RUN_ID attempt $ATTEMPT: not retrying, a re-run cannot fix a non-shard failure: $(paste -sd ',' - <<<"$others" | sed 's/,/, /g')"
  exit 1
fi
shards="$(sed -E 's/.*build \((.*)\)$/\1/' <<<"$failed" | paste -sd ',' - | sed 's/,/, /g')"
if [ "$ATTEMPT" -ge "$MAX_ATTEMPTS" ]; then
  note error "run $RUN_ID still has $n_failed failed shard job(s) after $ATTEMPT attempts; giving up: $shards"
  exit 1
fi

# 4. Re-run on fresh runners, then hand the next attempt to a new watcher.
if [ "$DRY_RUN" -eq 1 ]; then
  summary "dry run: would wait $((COOLDOWN / 60)) min, then re-run $n_failed failed shard job(s) of run $RUN_ID as attempt $((ATTEMPT + 1)) of $MAX_ATTEMPTS: $shards"
  dispatch_watcher $((ATTEMPT + 1))
  exit 0
fi
sleep "$COOLDOWN"
read_run
if [ "$RUN_ATTEMPT" -ne "$ATTEMPT" ] || [ "$STATUS" != "completed" ]; then
  summary "run $RUN_ID changed during the cool-down (attempt $RUN_ATTEMPT, $STATUS); standing down"
  exit 0
fi
# A rerun request is not idempotent: after a failed call, check whether it landed
# anyway before asking again.
for i in 1 2 3; do
  if gh run rerun "$RUN_ID" --failed; then break; fi
  sleep $((i * 30))
  read_run
  [ "$RUN_ATTEMPT" -gt "$ATTEMPT" ] && break
  if [ "$i" -eq 3 ]; then
    note error "could not re-run run $RUN_ID"
    exit 1
  fi
done
summary "re-ran $n_failed failed shard job(s) of run $RUN_ID as attempt $((ATTEMPT + 1)) of $MAX_ATTEMPTS: $shards"
dispatch_watcher $((ATTEMPT + 1))
