#!/usr/bin/env bash
# Deploys all CDK stacks using existing SSM secrets.
set -euo pipefail

P=/dcn/g4
R=eu-north-1

get() {
  aws ssm get-parameter \
    --region "$R" \
    --name "$P/$1" \
    --with-decryption \
    --query Parameter.Value \
    --output text
}

# Ensure all required parameters exist.
DB_PASSWORD=$(get db-password)
MQ_PASSWORD=$(get mq-password)

# Bootstrap CDK if necessary.
npx cdk bootstrap \
  "aws://$(aws sts get-caller-identity --query Account --output text)/$R"

# Deploy all stacks.
npx cdk deploy --all --require-approval never \
  --parameters DcnStack:DbPassword="$DB_PASSWORD" \
  --parameters DcnStack:MqPassword="$MQ_PASSWORD"

# Budgets are created with the CLI (CloudFormation has them only in us-east-1, blocked by the SCP).
bash "$(dirname "$0")/budgets.sh"
