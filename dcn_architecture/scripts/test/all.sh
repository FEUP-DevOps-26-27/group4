#!/usr/bin/env bash
# Runs every check. Usage: bash scripts/test/all.sh [base-url]   (default http://localhost:8080)
# Locally, add CLEANUP=1 to delete the test accounts afterwards.
dir=$(dirname "$0"); rc=0
for t in cors origin throttle; do bash "$dir/$t.sh" "$@" || rc=1; echo; done
sleep 4   # let the login throttle refill
bash "$dir/signup-limit.sh" "$@" || rc=1
echo; [[ $rc == 0 ]] && echo "ALL PASSED" || echo "SOME CHECKS FAILED"
exit $rc
