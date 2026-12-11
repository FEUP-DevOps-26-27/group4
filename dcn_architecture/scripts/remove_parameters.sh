#!/usr/bin/env bash
# Removes all DCN secrets from AWS SSM Parameter Store.
set -euo pipefail

P=/dcn/g4
R=eu-north-1

PARAMETERS=(
  jwt-private-key
  db-password
  mq-password
  service-key
)

echo "The following SSM parameters will be deleted:"
for PARAM in "${PARAMETERS[@]}"; do
  echo "  $P/$PARAM"
done

echo
read -r -p "Are you sure? (y/N): " CONFIRM

if [[ "$CONFIRM" != "y" && "$CONFIRM" != "Y" ]]; then
  echo "Deletion cancelled."
  exit 0
fi

for PARAM in "${PARAMETERS[@]}"; do
  echo "Deleting $P/$PARAM..."
  aws ssm delete-parameter \
    --region "$R" \
    --name "$P/$PARAM"
done

echo "All parameters deleted successfully."