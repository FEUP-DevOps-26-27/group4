#!/usr/bin/env bash
# Builds the React frontend against the deployed API Gateway and publishes it to S3 + CloudFront.
# Deploys DcnFrontendStack only; the backend stacks are not touched.
#   bash scripts/deploy-frontend.sh
# Set VITE_API_URL yourself to build against another gateway.
set -euo pipefail
export MSYS_NO_PATHCONV=1
cd "$(dirname "$0")/.."

export AWS_REGION=${AWS_REGION:-eu-north-1}
export AWS_ACCOUNT=${AWS_ACCOUNT:-$(aws sts get-caller-identity --query Account --output text)}

output() { # output <stack> <key>: prints the value, or nothing if the stack or output does not exist
  aws cloudformation describe-stacks --region "$AWS_REGION" --stack-name "$1" \
    --query "Stacks[0].Outputs[?OutputKey=='$2'].OutputValue" --output text 2>/dev/null || true
}

API_URL=${VITE_API_URL:-$(output DcnStack ApiUrl)}
if [[ -z "$API_URL" || "$API_URL" == None ]]; then
  echo "No ApiUrl found: deploy DcnStack first, or set VITE_API_URL." >&2
  exit 1
fi
echo "Building frontend against $API_URL"

# Variables set here take priority over frontend/.env.local, which usually points at localhost.
(cd ../frontend && { [[ -d node_modules ]] || npm ci; } && VITE_API_URL="$API_URL" VITE_API_MODE= npm run build)

npx cdk deploy DcnFrontendStack --exclusively --require-approval never --outputs-file frontend-outputs.json

SITE=$(output DcnFrontendStack FrontendUrl)
echo
echo "Frontend: $SITE"
if ! grep -q "\"$SITE\"" cdk.json; then
  echo "NOTE: $SITE is not in \"frontendOrigins\" in cdk.json. Add it and redeploy DcnStack,"
  echo "      otherwise the gateway's CORS blocks the site's API calls (login, register, ...)."
fi
