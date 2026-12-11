#!/usr/bin/env bash
# Per-IP signup limit: registers accounts until one gets 429 (limit 20 locally, 5 on AWS).
# Creates real accounts (email signup-test-*@example.com). Locally, CLEANUP=1 deletes them afterwards
# and resets the counter.
source "$(dirname "$0")/_common.sh"
MAX=${MAX:-25}
echo "Per-IP signup limit (up to $MAX attempts)"
created=0; code=
for i in $(seq 1 "$MAX"); do
  code=$(status -X POST "$API/users/register" -H 'content-type: application/json' \
    -d "$(json "signup-test-$RANDOM-$i@example.com")")
  [[ $code == 201 ]] && created=$((created+1))
  [[ $code == 429 ]] && break
  sleep 0.6   # stay under the register throttle (2/s) so we test the IP limit, not the throttle
done
echo "  accounts created before the limit: $created"
check "registration eventually refused" 429 "$code"
if [[ $code == 429 ]]; then
  retry=$(curl -s -o /dev/null -D - -X POST "$API/users/register" -H 'content-type: application/json' \
    -d "$(json "signup-test-$RANDOM@example.com")" | tr -d '\r' | grep -i '^retry-after:' | cut -d' ' -f2)
  check "429 carries Retry-After" yes "$([[ -n $retry ]] && echo yes || echo no)"
fi
if [[ ${CLEANUP:-0} == 1 ]]; then
  (cd "$(dirname "$0")/../.." && docker compose exec -T db psql -q -U dcn_admin -d users \
    -c "DELETE FROM users WHERE email LIKE 'signup-test-%@example.com'; TRUNCATE signups;") \
    && echo "  cleaned up test accounts and signup counter"
fi
done_
