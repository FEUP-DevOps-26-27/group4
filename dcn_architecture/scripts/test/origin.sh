#!/usr/bin/env bash
# Origin check on login/register: foreign browser origins get 403, no Origin (curl, servers) is allowed.
source "$(dirname "$0")/_common.sh"
echo "Origin check"
body='{"email":"nobody@example.com","password":"wrong-password"}'
login() { status -X POST "$API/users/login" -H 'content-type: application/json' -d "$body" "$@"; }
check "login from allowed origin (wrong password)" 401 "$(login -H "Origin: $ORIGIN")"
check "login from foreign origin" 403 "$(login -H 'Origin: https://evil.example')"
check "login without Origin (wrong password)" 401 "$(login)"
check "register from foreign origin" 403 \
  "$(status -X POST "$API/users/register" -H 'content-type: application/json' -H 'Origin: https://evil.example' -d "$(json "x$RANDOM@example.com")")"
done_
