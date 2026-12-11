#!/usr/bin/env bash
# Per-route throttling: N simultaneous logins, some must get 429 (login burst is 15).
# Uses Node for truly parallel requests (starting many curl processes is too slow on Windows).
source "$(dirname "$0")/_common.sh"
N=${N:-30}
echo "Throttling: $N parallel logins"
counts=$(node -e '
const [url, n] = process.argv.slice(1);
const go = () => fetch(url + "/users/login", { method: "POST", headers: { "content-type": "application/json" },
  body: JSON.stringify({ email: "nobody@example.com", password: "wrong-password" }) }).then((r) => r.status, () => 0);
Promise.all(Array.from({ length: +n }, go)).then((s) => {
  const c = {}; s.forEach((x) => (c[x] = (c[x] || 0) + 1));
  console.log(Object.entries(c).map(([k, v]) => k + ":" + v).join(" "));
});' "$API" "$N")
echo "  status counts: $counts"
check "some requests were throttled" yes "$([[ $counts == *429:* ]] && echo yes || echo no)"
check "none failed with 5xx" no "$([[ $counts =~ (^| )5[0-9][0-9]: ]] && echo yes || echo no)"
done_
