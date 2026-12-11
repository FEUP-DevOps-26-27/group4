#!/usr/bin/env bash
# Creates (or recreates) the cost budgets with the AWS CLI.
# They are not in CDK because CloudFormation offers AWS::Budgets::Budget only in us-east-1,
# which the organization SCP blocks. Run after DcnBudgetStack is deployed: both budgets publish to its
# kill-switch topic at 100% actual spend.
#   bash scripts/budgets.sh           create/refresh the budgets
#   bash scripts/budgets.sh --delete  delete them
#
# Two whole-account budgets, counting real usage (credits are NOT subtracted, so spending that credits
# pay for still shows):
#   dcn-g4-total-daily    limit budgetDailyLimitUsd: catches a runaway within about a day
#   dcn-g4-total-monthly  limit budgetLimitUsd:      emails at 50/80/100% and forecast 100%
# Either one at 100% actual fires the kill switch (lib/kill-switch/index.js), which shuts everything down.
# AWS updates billing data a few times a day; the usage alarms (lib/budget-stack.ts) react faster.
set -euo pipefail
export MSYS_NO_PATHCONV=1
cd "$(dirname "$0")/.."
set -a; [ -f .env ] && . ./.env; set +a
R=${AWS_REGION:-eu-north-1}
ACCOUNT=$(aws sts get-caller-identity --query Account --output text)
EMAIL=$(node -p "require('./cdk.json').context.budgetEmail")
MONTHLY=$(node -p "require('./cdk.json').context.budgetLimitUsd")
DAILY=$(node -p "require('./cdk.json').context.budgetDailyLimitUsd")

# name | time unit | limit
BUDGETS=(
  "dcn-g4-total-daily|DAILY|$DAILY"
  "dcn-g4-total-monthly|MONTHLY|$MONTHLY"
)
# Per-service budgets from earlier versions of this script; deleted if found.
OLD=(dcn-g4-aurora dcn-g4-amazon-mq dcn-g4-lambda dcn-g4-apigateway)

exists() { aws budgets describe-budget --account-id "$ACCOUNT" --budget-name "$1" >/dev/null 2>&1; }
remove() { if exists "$1"; then aws budgets delete-budget --account-id "$ACCOUNT" --budget-name "$1"; echo "Deleted $1"; fi; }

if [[ "${1:-}" == "--delete" ]]; then
  for b in "${BUDGETS[@]}"; do remove "${b%%|*}"; done
  for n in "${OLD[@]}"; do remove "$n"; done
  exit 0
fi

TOPIC=$(aws cloudformation describe-stacks --region "$R" --stack-name DcnBudgetStack \
  --query "Stacks[0].Outputs[?OutputKey=='KillTopicArn'].OutputValue" --output text)
[[ "$TOPIC" == arn:* ]] || { echo "KillTopicArn not found: deploy DcnBudgetStack first." >&2; exit 1; }

notification() { # $1 type, $2 percent, $3 yes = also fire the kill switch
  local subs="{\"SubscriptionType\":\"EMAIL\",\"Address\":\"$EMAIL\"}"
  [[ "${3:-}" == yes ]] && subs+=",{\"SubscriptionType\":\"SNS\",\"Address\":\"$TOPIC\"}"
  echo "{\"Notification\":{\"NotificationType\":\"$1\",\"ComparisonOperator\":\"GREATER_THAN\",\"Threshold\":$2,\"ThresholdType\":\"PERCENTAGE\"},\"Subscribers\":[$subs]}"
}

for b in "${BUDGETS[@]}"; do
  IFS='|' read -r name unit limit <<<"$b"
  [[ "$limit" =~ ^[0-9]+(\.[0-9]+)?$ ]] || { echo "Set a numeric limit for $name in cdk.json" >&2; exit 1; }
  if [[ "$unit" == DAILY ]]; then
    notes="[$(notification ACTUAL 100 yes)]" # daily budgets support actual-spend alerts only
  else
    notes="[$(notification ACTUAL 50),$(notification ACTUAL 80),$(notification ACTUAL 100 yes),$(notification FORECASTED 100)]"
  fi
  budget="{\"BudgetName\":\"$name\",\"BudgetType\":\"COST\",\"TimeUnit\":\"$unit\",\"BudgetLimit\":{\"Amount\":\"$limit\",\"Unit\":\"USD\"},\"CostTypes\":{\"IncludeCredit\":false}}"
  # Recreate so changes to the limit, email or topic always apply.
  remove "$name" >/dev/null
  aws budgets create-budget --account-id "$ACCOUNT" --budget "$budget" --notifications-with-subscribers "$notes"
  echo "Created $name ($unit, limit $limit USD, kill switch at 100% actual)"
done
for n in "${OLD[@]}"; do remove "$n"; done
