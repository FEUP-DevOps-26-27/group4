#!/usr/bin/env bash
# CORS: the allowed origin gets Access-Control-Allow-Origin, any other origin gets none.
source "$(dirname "$0")/_common.sh"
echo "CORS preflight"
acao() { curl -s -o /dev/null -D - -X OPTIONS "$API/users/login" -H "Origin: $1" \
  -H "Access-Control-Request-Method: POST" | tr -d '\r' | grep -i '^access-control-allow-origin:' | cut -d' ' -f2; }
check "allowed origin is echoed back" "$ORIGIN" "$(acao "$ORIGIN")"
check "foreign origin gets no CORS header" "" "$(acao https://evil.example)"
done_
