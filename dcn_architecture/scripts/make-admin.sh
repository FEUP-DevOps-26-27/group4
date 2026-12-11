#!/usr/bin/env bash
# Changes an account's roles in the DEPLOYED Users service, without going through the app.
# Use it to create the first admin, or to recover if no admin can sign in. After that, admins manage
# roles in the app (Admin > Users), which also checks the rules (for example, never zero admins).
#   bash scripts/make-admin.sh you@example.com                   add "admin"
#   bash scripts/make-admin.sh you@example.com --remove admin    remove "admin"
#   bash scripts/make-admin.sh you@example.com --enable          also reactivate a suspended account
#
# It invokes the Users Lambda's "grantRole" task directly. That needs lambda:InvokeFunction on the
# function (AWS credentials for this account): it is not reachable over HTTP. The change is recorded in
# the audit log as "system.roles_granted". The account must exist (register on the site first), and
# its owner must sign in again to get a token with the new roles.
set -euo pipefail
export MSYS_NO_PATHCONV=1
cd "$(dirname "$0")/.."

EMAIL=${1:?usage: make-admin.sh <email> [--remove admin] [--enable]}
shift
PAYLOAD_EXTRA='"add":["admin"]'
ENABLE=false
while [[ $# -gt 0 ]]; do
  case "$1" in
    --remove) PAYLOAD_EXTRA="\"remove\":[\"${2:?--remove needs a role}\"]"; shift 2 ;;
    --enable) ENABLE=true; shift ;;
    *) echo "Unknown option $1" >&2; exit 1 ;;
  esac
done
export AWS_REGION=${AWS_REGION:-eu-north-1}

# list-stack-resources pages through every resource (describe-stack-resources stops at 100).
FN=$(aws cloudformation list-stack-resources --region "$AWS_REGION" --stack-name DcnStack \
  --query "StackResourceSummaries[?ResourceType=='AWS::Lambda::Function' && starts_with(LogicalResourceId,'UsersFn')].PhysicalResourceId" \
  --output text)
FN=${FN%%[[:space:]]*}
if [[ -z "$FN" || "$FN" == None ]]; then echo "Users Lambda not found in stack DcnStack." >&2; exit 1; fi

PAYLOAD=$(E=$EMAIL X=$PAYLOAD_EXTRA EN=$ENABLE node -e '
  const p = { task: "grantRole", email: process.env.E, ...JSON.parse(`{${process.env.X}}`) };
  if (process.env.EN === "true") p.enable = true;
  console.log(JSON.stringify(p));')

OUT=.make-admin-out.json
trap 'rm -f "$OUT"' EXIT
aws lambda invoke --region "$AWS_REGION" --function-name "$FN" --cli-binary-format raw-in-base64-out \
  --payload "$PAYLOAD" "$OUT" > /dev/null

node -e '
  const r = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
  if (r.errorMessage) { console.error("Lambda error: " + r.errorMessage); process.exit(1); }
  if (r.error) { console.error("Failed: " + r.error + (r.error === "user not found" ? " (register on the site first)" : "")); process.exit(1); }
  console.log(`${r.email} (${r.user_id}): roles ${r.before.join(",")} -> ${r.roles.join(",")}${r.disabled ? " (account is suspended)" : ""}`);
  console.log("Sign out and sign in again on the site to get a token with the new roles.");' "$OUT"
