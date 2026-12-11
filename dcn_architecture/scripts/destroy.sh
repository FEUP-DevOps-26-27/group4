#!/usr/bin/env bash
# Destroys all AWS CDK stacks in the configured region.
set -euo pipefail

R=eu-north-1

echo "This will destroy ALL CDK stacks in region $R."
echo "AWS Account: $(aws sts get-caller-identity --query Account --output text)"
echo

read -r -p "Are you sure you want to proceed? (y/N): " CONFIRM

if [[ "$CONFIRM" != "y" && "$CONFIRM" != "Y" ]]; then
  echo "Destruction cancelled."
  exit 0
fi

bash "$(dirname "$0")/budgets.sh" --delete
npx cdk destroy --all

echo "All budgets and CDK stacks destroyed."