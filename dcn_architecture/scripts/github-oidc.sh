#!/usr/bin/env bash
# One-time setup: lets GitHub Actions in this repo deploy to AWS without stored keys.
# Creates the GitHub OIDC identity provider (if missing) and the role "dcn-g4-github-deploy".
# Safe to re-run: it updates the role's trust and permissions.
#   bash scripts/github-oidc.sh [owner/repo]
#   BRANCHES="main my-branch" bash scripts/github-oidc.sh     also let pushes to my-branch deploy
set -euo pipefail
export MSYS_NO_PATHCONV=1

REPO=${1:-FEUP-DevOps-26-27/group4}
# Our GitHub organisation sends token subjects with immutable numeric IDs, for example
#   repo:FEUP-DevOps-26-27@330094479/group4@1480564805:ref:refs/heads/main
# (owner@owner_id/repo@repo_id). The IDs stop a deleted-and-recreated org or repo with the same
# name from getting this role. Find them in a failed AssumeRoleWithWebIdentity event in CloudTrail,
# or at https://api.github.com/repos/<owner>/<repo> (owner.id and id).
OWNER_ID=${OWNER_ID:-330094479}
REPO_ID=${REPO_ID:-1480564805}
ROLE=dcn-g4-github-deploy
R=eu-north-1
BRANCHES=${BRANCHES:-main} # branches allowed to deploy (space-separated)
# Each allowed context in both forms: with IDs (what our org sends now) and plain (GitHub's default).
SUBJECT_REPOS=("${REPO%%/*}@$OWNER_ID/${REPO#*/}@$REPO_ID" "$REPO")
SUBS=$(for r in "${SUBJECT_REPOS[@]}"; do
  for b in $BRANCHES; do printf '"repo:%s:ref:refs/heads/%s",' "$r" "$b"; done
done)
# Pull requests are deliberately NOT trusted: a PR runs the workflow file from its own branch, so
# anyone who can push a branch could deploy without review. PR checks in CI run without AWS access.
SUBS=${SUBS%,}
ACCOUNT=$(aws sts get-caller-identity --query Account --output text)
PROVIDER=arn:aws:iam::$ACCOUNT:oidc-provider/token.actions.githubusercontent.com

if ! aws iam get-open-id-connect-provider --open-id-connect-provider-arn "$PROVIDER" >/dev/null 2>&1; then
  aws iam create-open-id-connect-provider \
    --url https://token.actions.githubusercontent.com --client-id-list sts.amazonaws.com >/dev/null
  echo "Created OIDC provider"
fi

# Only pushes to this repo's deploy branches may assume the role.
TRUST=$(cat <<EOF
{"Version":"2012-10-17","Statement":[{"Effect":"Allow","Principal":{"Federated":"$PROVIDER"},
"Action":"sts:AssumeRoleWithWebIdentity",
"Condition":{"StringEquals":{"token.actions.githubusercontent.com:aud":"sts.amazonaws.com"},
"StringLike":{"token.actions.githubusercontent.com:sub":[${SUBS}]}}}]}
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
