#!/usr/bin/env bash
# Creates SSM SecureString secrets (once) and deploys both stacks.
set -euo pipefail
P=/dcn/g4; R=eu-west-1
get() { aws ssm get-parameter --region $R --name "$P/$1" --with-decryption --query Parameter.Value --output text; }
put() { aws ssm put-parameter --region $R --name "$P/$1" --type SecureString --value "$2" >/dev/null; }
rnd() { openssl rand -base64 48 | tr -dc 'A-Za-z0-9' | head -c 24; }
exists() {
  aws ssm get-parameter \
    --region "$R" \
    --name "$P/$1" >/dev/null 2>&1
}

#Generates a random password used to authenticate with the database.
if ! exists db-password; then
  put db-password "$(rnd)"
fi

#Generates a 2048-bit RSA private key. Used to sign JWT tokens
if ! exists jwt-private-key; then
  openssl genpkey -algorithm RSA -pkeyopt rsa_keygen_bits:2048 -out /tmp/jwt.pem 2>/dev/null
  put jwt-private-key "$(cat /tmp/jwt.pem)"; rm -f /tmp/jwt.pem
fi

#Generates a random password used to authenticate with the message queue.
if ! exists mq-password; then
  put mq-password "$(rnd)";
fi

#Generates 32 random bytes represented as 64 hexadecimal characters. Used for service-to-service authentication or API access.
if ! exists service-key; then
    put service-key "$(openssl rand -hex 32)"
fi

#Bootstraps the AWS CDK environment and deploys all stacks with the generated secrets.
npx cdk bootstrap "aws://$(aws sts get-caller-identity --query Account --output text)/$R"

#Deploys all stacks with the generated secrets.
npx cdk deploy --all \
  --parameters DcnStack:DbPassword="$(get db-password)" \
  --parameters DcnStack:MqPassword="$(get mq-password)"