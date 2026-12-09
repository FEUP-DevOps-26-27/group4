#!/usr/bin/env bash
# Used by .github/workflows/deploy-infra.yml (also runnable locally).
#   bash scripts/ci.sh diff     show what would change; fail if a URL would change
#   bash scripts/ci.sh deploy   same check, then deploy both stacks
# Set ALLOW_REPLACE=true to deploy even if the Gateway or broker would be replaced.
set -euo pipefail
export MSYS_NO_PATHCONV=1
cd "$(dirname "$0")/.."

MODE=${1:?usage: ci.sh diff|deploy}
P=/dcn/g4
export AWS_REGION=${AWS_REGION:-eu-north-1}
export AWS_ACCOUNT=${AWS_ACCOUNT:-$(aws sts get-caller-identity --query Account --output text)}

get() { aws ssm get-parameter --region "$AWS_REGION" --name "$P/$1" --with-decryption --query Parameter.Value --output text; }
DB_PASSWORD=$(get db-password)
MQ_PASSWORD=$(get mq-password)
if [[ -n "${GITHUB_ACTIONS:-}" ]]; then echo "::add-mask::$DB_PASSWORD"; echo "::add-mask::$MQ_PASSWORD"; fi
PARAMS=(--parameters "DcnStack:DbPassword=$DB_PASSWORD" --parameters "DcnStack:MqPassword=$MQ_PASSWORD")

# Replacing the Gateway changes ApiUrl (and the JWT issuer); replacing the broker changes its endpoint.
# Both break every other group, so stop unless explicitly allowed.
npx cdk diff "${PARAMS[@]}" 2>&1 | tee diff.txt
GUARDED='AWS::ApiGatewayV2::Api|AWS::AmazonMQ::Broker'
if grep -E "($GUARDED)" diff.txt | grep -Eq '^\[-\]|replace'; then
  echo "::error::This change would delete or replace the API Gateway or the broker, changing URLs other groups use."
  if [[ "${ALLOW_REPLACE:-false}" != "true" ]]; then exit 1; fi
  echo "ALLOW_REPLACE=true, continuing."
fi
[[ "$MODE" == diff ]] && exit 0

npx cdk deploy --all --require-approval never "${PARAMS[@]}" --outputs-file outputs.json
