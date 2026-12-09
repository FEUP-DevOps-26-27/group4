#!/usr/bin/env bash
# Creates (or recreates) the cost budgets with the AWS CLI.
# They are not in CDK because CloudFormation offers AWS::Budgets::Budget only in us-east-1,
# which the organization SCP blocks. Run after DcnBudgetStack is deployed: the total budget
# publishes to its kill-switch topic at 100% actual spend.
#   bash scripts/budgets.sh           create/refresh all budgets
#   bash scripts/budgets.sh --delete  delete them
set -euo pipefail
export MSYS_NO_PATHCONV=1
cd "$(dirname "$0")/.."

set -a; [ -f .env ] && . ./.env; set +a
R=${AWS_REGION:-eu-north-1}
ACCOUNT=$(aws sts get-caller-identity --query Account --output text)
EMAIL=$(node -p "require('./cdk.json').context.budgetEmail")
LIMIT=$(node -p "require('./cdk.json').context.budgetLimitUsd ?? 1")

# name | service filter ('' = whole account) | kill switch at 100% actual
BUDGETS=(
  "dcn-g4-total-monthly||yes"
  "dcn-g4-aurora|Amazon Relational Database Service|"
  "dcn-g4-amazon-mq|Amazon MQ|"
  "dcn-g4-lambda|AWS Lambda|"
  "dcn-g4-apigateway|Amazon API Gateway|"
)

exists() { aws budgets describe-budget --account-id "$ACCOUNT" --budget-name "$1" >/dev/null 2>&1; }

if [[ "${1:-}" == "--delete" ]]; then
  for b in "${BUDGETS[@]}"; do
    name=${b%%|*}
    if exists "$name"; then aws budgets delete-budget --account-id "$ACCOUNT" --budget-name "$name"; echo "Deleted $name"; fi
  done
  exit 0
fi

TOPIC=$(aws cloudformation describe-stacks --region "$R" --stack-name DcnBudgetStack \
  --query "Stacks[0].Outputs[?OutputKey=='KillTopicArn'].OutputValue" --output text)
[[ "$TOPIC" == arn:* ]] || { echo "KillTopicArn not found: deploy DcnBudgetStack first." >&2; exit 1; }

notifications() { # $1 = yes to add the kill-switch topic at 100% actual
  local out="" sep="" type pct subs
  for n in ACTUAL:50 ACTUAL:80 ACTUAL:100 FORECASTED:100; do
    type=${n%%:*}; pct=${n##*:}
    subs="{\"SubscriptionType\":\"EMAIL\",\"Address\":\"$EMAIL\"}"
    [[ "$1" == yes && "$n" == ACTUAL:100 ]] && subs+=",{\"SubscriptionType\":\"SNS\",\"Address\":\"$TOPIC\"}"
    out+="$sep{\"Notification\":{\"NotificationType\":\"$type\",\"ComparisonOperator\":\"GREATER_THAN\",\"Threshold\":$pct,\"ThresholdType\":\"PERCENTAGE\"},\"Subscribers\":[$subs]}"
    sep=","
  done
  echo "[$out]"
}

for b in "${BUDGETS[@]}"; do
  IFS='|' read -r name service kill <<<"$b"
  filters=""
  [[ -n "$service" ]] && filters=",\"CostFilters\":{\"Service\":[\"$service\"]}"
  # Credits would hide spending that the free tier does not cover.
  budget="{\"BudgetName\":\"$name\",\"BudgetType\":\"COST\",\"TimeUnit\":\"MONTHLY\",\"BudgetLimit\":{\"Amount\":\"$LIMIT\",\"Unit\":\"USD\"},\"CostTypes\":{\"IncludeCredit\":true}$filters}"
  # Recreate so changes to the limit, email or topic always apply.
  exists "$name" && aws budgets delete-budget --account-id "$ACCOUNT" --budget-name "$name"
  aws budgets create-budget --account-id "$ACCOUNT" --budget "$budget" \
    --notifications-with-subscribers "$(notifications "${kill:-no}")"
  echo "Created $name (limit $LIMIT USD)"
done
