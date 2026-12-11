#!/usr/bin/env bash
# One-time setup: lets GitHub Actions in this repo deploy to AWS without stored keys.
# Creates the GitHub OIDC identity provider (if missing) and the role "dcn-g4-github-deploy".
# Safe to re-run: it updates the role's trust and permissions.
#   bash scripts/github-oidc.sh [owner/repo]
#   BRANCHES="main my-branch" bash scripts/github-oidc.sh     also let pushes to my-branch deploy
set -euo pipefail
export MSYS_NO_PATHCONV=1

REPO=${1:-FEUP-DevOps-26-27/group4}
ROLE=dcn-g4-github-deploy
R=eu-north-1
BRANCHES=${BRANCHES:-main} # branches allowed to deploy (space-separated)
SUBS=$(for b in $BRANCHES; do printf '"repo:%s:ref:refs/heads/%s",' "$REPO" "$b"; done)
ACCOUNT=$(aws sts get-caller-identity --query Account --output text)
PROVIDER=arn:aws:iam::$ACCOUNT:oidc-provider/token.actions.githubusercontent.com

if ! aws iam get-open-id-connect-provider --open-id-connect-provider-arn "$PROVIDER" >/dev/null 2>&1; then
  aws iam create-open-id-connect-provider \
    --url https://token.actions.githubusercontent.com --client-id-list sts.amazonaws.com >/dev/null
  echo "Created OIDC provider"
fi

# Only this repo's deploy branches and its pull requests (diff) may assume the role.
TRUST=$(cat <<EOF
{"Version":"2012-10-17","Statement":[{"Effect":"Allow","Principal":{"Federated":"$PROVIDER"},
"Action":"sts:AssumeRoleWithWebIdentity",
"Condition":{"StringEquals":{"token.actions.githubusercontent.com:aud":"sts.amazonaws.com"},
"StringLike":{"token.actions.githubusercontent.com:sub":[${SUBS}"repo:$REPO:pull_request"]}}}]}
EOF
)

# The CDK CLI does the real work through the bootstrap roles; this role only needs to assume them,
# read the two deploy-time passwords, and read stack outputs.
POLICY=$(cat <<EOF
{"Version":"2012-10-17","Statement":[
{"Effect":"Allow","Action":"sts:AssumeRole","Resource":"arn:aws:iam::$ACCOUNT:role/cdk-hnb659fds-*-$ACCOUNT-$R"},
{"Effect":"Allow","Action":"ssm:GetParameter","Resource":["arn:aws:ssm:$R:$ACCOUNT:parameter/dcn/g4/db-password","arn:aws:ssm:$R:$ACCOUNT:parameter/dcn/g4/mq-password"]},
{"Effect":"Allow","Action":"cloudformation:DescribeStacks","Resource":"*"}]}
EOF
)

if aws iam get-role --role-name "$ROLE" >/dev/null 2>&1; then
  aws iam update-assume-role-policy --role-name "$ROLE" --policy-document "$TRUST"
else
  aws iam create-role --role-name "$ROLE" --assume-role-policy-document "$TRUST" \
    --description "GitHub Actions deploy for $REPO" >/dev/null
  echo "Created role $ROLE"
fi
aws iam put-role-policy --role-name "$ROLE" --policy-name cdk-deploy --policy-document "$POLICY"

ARN=$(aws iam get-role --role-name "$ROLE" --query Role.Arn --output text)
echo
echo "Done. In GitHub: Settings > Secrets and variables > Actions > Variables, add"
echo "  AWS_DEPLOY_ROLE_ARN = $ARN"
