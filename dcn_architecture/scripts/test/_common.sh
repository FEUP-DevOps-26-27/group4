# Shared helpers. Usage in each script: source "$(dirname "$0")/_common.sh"
# Base URL: first argument, or $API, or the local gateway.
API=${1:-${API:-http://localhost:8080}}
API=${API%/}
ORIGIN=${ORIGIN:-http://localhost:5173}   # an allowed frontend origin
PASS=0; FAIL=0
check() { # check "<description>" <expected> <actual>
  if [[ "$2" == "$3" ]]; then echo "  ok    $1 ($3)"; PASS=$((PASS+1))
  else echo "  FAIL  $1: expected $2, got $3"; FAIL=$((FAIL+1)); fi
}
status() { curl -s -o /dev/null -w '%{http_code}' "$@"; }
json() { printf '{"name":"Test","email":"%s","password":"password123"}' "$1"; }
done_() { echo "  $PASS passed, $FAIL failed"; [[ $FAIL -eq 0 ]]; }
echo "Target: $API"
