#!/usr/bin/env bash
# Creates SSM SecureString secrets (once), bundles users-service, and deploys all stacks in one pass.
set -euo pipefail
export MSYS_NO_PATHCONV=1

# Region comes from .env (the org SCP only allows eu-north-1).
set -a; [ -f .env ] && . ./.env; set +a
P=/dcn/g4; R=${AWS_REGION:-eu-north-1}
get() { aws ssm get-parameter --region $R --name "$P/$1" --with-decryption --query Parameter.Value --output text; }
put() { aws ssm put-parameter --region $R --name "$P/$1" --type SecureString --value "$2" >/dev/null; }
rnd() { openssl rand -base64 48 | tr -dc 'A-Za-z0-9' | head -c 24; }
exists() {
  aws ssm get-parameter \
    --region "$R" \
    --name "$P/$1" >/dev/null 2>&1
}

if ! exists db-password; then
  put db-password "$(rnd)"
fi

if ! exists jwt-private-key; then
  put jwt-private-key "$(openssl genpkey -algorithm RSA -pkeyopt rsa_keygen_bits:2048 2>/dev/null)"
fi

if ! exists mq-password; then
  put mq-password "$(rnd)"
fi

if ! exists service-key; then
  put service-key "$(openssl rand -hex 32)"
fi

(cd users-service && npm install && npm run build)

npx cdk bootstrap "aws://$(aws sts get-caller-identity --query Account --output text)/$R"

npx cdk deploy --all --require-approval never \
  --parameters DcnStack:DbPassword="$(get db-password)" \
  --parameters DcnStack:MqPassword="$(get mq-password)"

# Budgets are created with the CLI (CloudFormation has them only in us-east-1, blocked by the SCP).
bash scripts/budgets.sh