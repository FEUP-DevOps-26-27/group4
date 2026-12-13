#!/usr/bin/env bash
# Sets up the AWS broker for the other groups: one user per group with its own permissions and limits,
# the agreed exchanges, and the queue rules. Safe to run again. Group passwords are kept in SSM
# Parameter Store at /dcn/g4/mq-users/<user> and never printed.
#   bash scripts/broker-setup.sh --dry-run   show what would change, change nothing
#   bash scripts/broker-setup.sh             apply
# Send a group its password: aws ssm get-parameter --name /dcn/g4/mq-users/<user> --with-decryption
set -euo pipefail
export MSYS_NO_PATHCONV=1
cd "$(dirname "$0")/.."

set -a; [ -f .env ] && . ./.env; set +a
R=${AWS_REGION:-eu-north-1}
NAME=${BROKER_NAME:-dcn-g4-rabbitmq-3}

# tr -d '\r': the AWS CLI on Windows ends its output with \r, which breaks the URL and the password.
ID=$(aws mq list-brokers --region "$R" --query "BrokerSummaries[?BrokerName=='$NAME'].BrokerId" --output text | tr -d '\r')
[ -n "$ID" ] && [ "$ID" != "None" ] || { echo "No broker named $NAME in $R" >&2; exit 1; }

BROKER_API=$(aws mq describe-broker --region "$R" --broker-id "$ID" --query 'BrokerInstances[0].ConsoleURL' --output text | tr -d '\r') \
BROKER_ADMIN_PASSWORD=$(aws ssm get-parameter --region "$R" --name /dcn/g4/mq-password --with-decryption --query Parameter.Value --output text | tr -d '\r') \
PASSWORD_STORE=ssm AWS_REGION="$R" \
  node scripts/broker-setup.mjs "$@"
