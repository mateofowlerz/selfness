#!/bin/zsh
# Every 5 min (launchd): look at the ask service on Railway. If it's broken, wake a fork of the Claude session
# that built it to diagnose, fix, test in the [test] lane and redeploy. At most one repair attempt per hour.
set -uo pipefail
SITE=${0:A:h:h}
CFG=$HOME/.config/rmsend
STATE=$CFG/sidecar
mkdir -p $STATE
LOG=$HOME/Library/Logs/remarkable-sidecar.log
SESSION=${SIDECAR_SESSION:-ad3de218-7582-4b37-8e20-12fba9f88cfe}
CLAUDE=${CLAUDE_BIN:-$(ls -d $HOME/.local/share/fnm/node-versions/*/installation/bin/claude | tail -1)}
export PATH=${CLAUDE:h}:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:$HOME/.local/bin
log() { print -r -- "$(date -u +%FT%TZ) $*" >> $LOG; }

source $CFG/railway-ids
TOKEN=$(cat $CFG/railway-token)
gql() { curl -s --max-time 30 https://backboard.railway.com/graphql/v2 -H "content-type: application/json" -H "Authorization: Bearer $TOKEN" -d "$1"; }

DEP=$(gql "{\"query\":\"{ deployments(first:1, input:{serviceId:\\\"$SID\\\"}) { edges { node { id status createdAt } } } }\"}")
read ID STATUS CREATED <<<"$(python3 -c "import json,sys;n=json.loads(sys.argv[1])['data']['deployments']['edges'][0]['node'];print(n['id'],n['status'],n['createdAt'])" "$DEP" 2>/dev/null)"
if [[ -z "${ID:-}" ]]; then log "could not reach Railway"; exit 0; fi
SINCE=$(date -u -v-30M +%Y-%m-%dT%H:%M:%SZ)
RECENT=$(gql "{\"query\":\"{ deploymentLogs(deploymentId:\\\"$ID\\\", limit:500, startDate:\\\"$SINCE\\\") { message } }\"}" |
  python3 -c "import json,sys;[print(l['message']) for l in json.load(sys.stdin)['data']['deploymentLogs']]" 2>/dev/null)

problems=()
[[ "$STATUS" =~ ^(SUCCESS|BUILDING|DEPLOYING|INITIALIZING|QUEUED|WAITING)$ ]] || problems+=("deployment $ID is $STATUS")
age=$(( $(date -u +%s) - $(date -j -u -f %Y-%m-%dT%H:%M:%S "${CREATED%%.*}" +%s 2>/dev/null || echo 0) ))
if [[ "$STATUS" == SUCCESS && $age -gt 1800 ]] && ! grep -q "heartbeat" <<<"$RECENT"; then
  problems+=("no heartbeat in the last 30 minutes (service hung or dead)")
fi
for pat in "CLAUDE CANARY FAILED" "GAVE UP" "FATAL" "renew failed" "Unhandled" "TypeError" "ReferenceError"; do
  n=$(grep -c "$pat" <<<"$RECENT")
  (( n > 0 )) && problems+=("$n log line(s) with '$pat' in the last 30 min")
done
fails=$(grep -c "will retry" <<<"$RECENT")
(( fails >= 3 )) && problems+=("$fails failed answers queued for retry in the last 30 min")

if (( ${#problems} == 0 )); then
  [[ -f $STATE/broken ]] && { log "healthy again"; rm -f $STATE/broken; }
  exit 0
fi
summary=${(j:; :)problems}
log "PROBLEM: $summary"
touch $STATE/broken
[[ -n "${SIDECAR_DRY:-}" ]] && { print -r -- "would repair: $summary"; exit 0; }
if [[ -f $STATE/last-fix ]] && (( $(date +%s) - $(stat -f %m $STATE/last-fix) < 3600 )); then
  log "a repair ran less than an hour ago; waiting"
  exit 0
fi
if [[ -f $STATE/lock ]] && kill -0 $(cat $STATE/lock) 2>/dev/null; then exit 0; fi
echo $$ > $STATE/lock
touch $STATE/last-fix

PROMPT="You are the reMarkable ask-service sidecar: a fork of the session that built this system, woken by scripts/remarkable-sidecar.sh because production looks broken. Nobody is watching; work autonomously.

Problem detected: $summary
Latest deployment: $ID ($STATUS, created $CREATED)
Production log lines from the last 30 minutes:
$(tail -80 <<<"$RECENT")

Do this:
1. Diagnose from the logs (pull more with the Railway GraphQL API as in scripts/remarkable-ask-deploy.sh). If it's transient or outside our control (Claude usage limit, reMarkable outage, an expired login that needs the user), fix nothing: write a short explanation to ~/.config/rmsend/sidecar/needs-you.txt and stop.
2. Otherwise fix the code in ~/dev/other/selfness/site (remarkable-ask.mts, app/lib/remarkable/*). Keep the change minimal.
3. Verify: npx tsc on the script, npx tsx scripts/remarkable-replay.mts must pass, and run the service locally in the test lane (RM_LANE=test, a copy of test-state.json) against the [test] document, injecting strokes with scripts/remarkable-inject.mts if needed, until it answers.
4. Commit on a branch named sidecar/<short-slug> and deploy only with scripts/remarkable-ask-deploy.sh (it rolls back on failure). Never touch the reMarkable library outside [test] documents.
5. Append a 2-3 line summary of what you found and did to ~/Library/Logs/remarkable-sidecar.log."

log "waking Claude to repair"
cd $HOME && $CLAUDE -p --resume $SESSION --fork-session --permission-mode acceptEdits \
  --allowedTools "Bash,Read,Edit,Write,Grep,Glob" "$PROMPT" >> $LOG 2>&1
log "repair session ended (exit $?)"
rm -f $STATE/lock
