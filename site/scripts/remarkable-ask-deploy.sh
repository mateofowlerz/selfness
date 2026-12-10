#!/bin/zsh
set -euo pipefail
SITE=${0:A:h:h}
CFG=$HOME/.config/rmsend
source $CFG/railway-ids
TOKEN=$(cat $CFG/railway-token)
gql() { curl -s https://backboard.railway.com/graphql/v2 -H "content-type: application/json" -H "Authorization: Bearer $TOKEN" -d "$1"; }
latest() { gql "{\"query\":\"{ deployments(first:5, input:{serviceId:\\\"$SID\\\"}) { edges { node { id status } } } }\"}"; }
logs() { gql "{\"query\":\"{ deploymentLogs(deploymentId:\\\"$1\\\", limit:200) { message } }\"}" | python3 -c "import json,sys;[print(l['message']) for l in json.load(sys.stdin)['data']['deploymentLogs']]"; }

PREV=$(latest | python3 -c "import json,sys;e=[x['node'] for x in json.load(sys.stdin)['data']['deployments']['edges'] if x['node']['status']=='SUCCESS'];print(e[0]['id'] if e else '')")
echo "previous good deployment: ${PREV:-none}"

STAGE=$(mktemp -d)
mkdir -p $STAGE/app/lib/remarkable $STAGE/scripts
cp $SITE/app/lib/remarkable/{editor.ts,sticky.ts,detect.ts,font-ems-readability.json} $STAGE/app/lib/remarkable/
cp $SITE/scripts/remarkable-ask.mts $SITE/scripts/remarkable-ask.Dockerfile $STAGE/scripts/
L=$STAGE/app/lib/remarkable
VERSION=$(cat $STAGE/scripts/remarkable-ask.mts $L/editor.ts $L/sticky.ts $L/detect.ts | shasum | cut -c1-10)
echo "deploying version $VERSION"
(cd $STAGE && RAILWAY_TOKEN=$(cat $CFG/railway-project-token) railway up --service "$SID" --detach >/dev/null)
rm -rf $STAGE

sleep 15
NEW=""
for i in {1..90}; do
  read NEW STATUS <<<"$(latest | python3 -c "import json,sys;n=json.load(sys.stdin)['data']['deployments']['edges'][0]['node'];print(n['id'],n['status'])")"
  [[ "$NEW" != "$PREV" && "$STATUS" =~ ^(SUCCESS|FAILED|CRASHED)$ ]] && break
  sleep 10
done
echo "new deployment $NEW: $STATUS"

healthy=0
if [[ "$STATUS" == SUCCESS ]]; then
  for i in {1..12}; do
    out=$(logs $NEW)
    if grep -q "version $VERSION" <<<"$out" && grep -q "watching for green highlights" <<<"$out"; then healthy=1; break; fi
    grep -qE "FATAL|Error:|SyntaxError" <<<"$out" && break
    sleep 10
  done
fi

if (( healthy )); then
  echo "HEALTHY: version $VERSION is live"
  exit 0
fi
echo "UNHEALTHY: recent logs:"; logs $NEW | tail -15
if [[ -n "$PREV" ]]; then
  gql "{\"query\":\"mutation { deploymentRollback(id:\\\"$PREV\\\") }\"}" >/dev/null && echo "ROLLED BACK to $PREV"
fi
exit 1
