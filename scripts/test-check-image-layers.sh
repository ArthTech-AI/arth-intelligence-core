#!/usr/bin/env bash
# test-check-image-layers.sh — self-test for the personal-path part of
# scripts/check-image-layers.py, on synthetic images built FROM the same base
# as the real image.
#
#   1. A real-looking home path planted by OUR layer in /opt, /usr, /etc, /var,
#      /root/.cache and /root/.local/share/pnpm is found in every location.
#   2. Output is redacted: the planted name and an owner token never appear.
#   3. A clean image (placeholder paths only) passes.
#   4. Edition rules (ee-seams §1.7): --forbid-path / --forbid-bytes-hex hit a
#      planted ee dir and symbol (even when a later layer deletes it), a missing
#      --require-bytes-hex is a finding, a hex value is never printed decoded,
#      and a bad hex is exit 2.
#
# Needs docker and the base image loaded locally (BASE, default node:22-alpine).
# Usage: bash scripts/test-check-image-layers.sh   (exit 0 = all checks pass)
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SCAN="${SCAN:-$HERE/check-image-layers.py}"
BASE="${BASE:-node:22-alpine}"
TAG="layerscan-selftest-$$"
WORK="$(mktemp -d)"
trap 'docker rmi -f "$TAG-bad" "$TAG-clean" "$TAG-ee" >/dev/null 2>&1 || true; rm -rf "$WORK"' EXIT

# Built at runtime so this file does not trip the source gate.
US="Us""ers"
NAME="jdoe""42"
TOKEN="Secret""Owner99"
fails=0
check() { if [ "$1" = "$2" ]; then echo "PASS $3"; else echo "FAIL $3 (got '$1', want '$2')"; fails=$((fails + 1)); fi; }

LOCS="opt/p.js usr/local/bin/p.js etc/p.conf var/www/p.js root/.cache/p.js root/.local/share/pnpm/p.js"

mkdir -p "$WORK/bad" "$WORK/clean"
{
    echo "FROM $BASE"
    for loc in $LOCS; do
        mkdir -p "$WORK/bad/$(dirname "$loc")"
        printf 'const p = "/%s/%s/proj";\n' "$US" "$NAME" > "$WORK/bad/$loc"
        echo "COPY $loc /$loc"
    done
    printf 'owner = "/%s/%s/x"\n' "$US" "$TOKEN" > "$WORK/bad/token.txt"
    echo "COPY token.txt /srv/token.txt"
} > "$WORK/bad/Dockerfile"
{
    echo "FROM $BASE"
    printf 'const p = "/%s/you/proj";\n' "$US" > "$WORK/clean/p.js"
    echo "COPY p.js /opt/p.js"
} > "$WORK/clean/Dockerfile"

docker build -q -t "$TAG-bad" "$WORK/bad" >/dev/null
docker build -q -t "$TAG-clean" "$WORK/clean" >/dev/null

rc=0
out="$(PERSONAL_DENYLIST="$TOKEN" python3 -I "$SCAN" "$TAG-bad" --base "$BASE" --skip-entry-check 2>&1)" || rc=$?
check "$rc" "1" "planted paths make the gate fail"
for loc in $LOCS srv/token.txt; do
    if grep -qF -- "$loc" <<<"$out"; then echo "PASS found /$loc"; else echo "FAIL missed /$loc"; fails=$((fails + 1)); fi
done
if grep -qiF -- "$NAME" <<<"$out"; then echo "FAIL planted name printed"; fails=$((fails + 1)); else echo "PASS planted name redacted"; fi
if grep -qiF -- "$TOKEN" <<<"$out"; then echo "FAIL owner token printed"; fails=$((fails + 1)); else echo "PASS owner token never printed"; fi
if grep -qF -- "<owner token #1>" <<<"$out"; then echo "PASS token-named path reported by number"; else echo "FAIL token-named path not reported by number"; fails=$((fails + 1)); fi

rc=0
python3 -I "$SCAN" "$TAG-clean" --base "$BASE" --skip-entry-check >/dev/null 2>&1 || rc=$?
check "$rc" "0" "clean image passes"

# --- 4. edition rules -------------------------------------------------------
SYM="Control""RoomLive"
SYM_HEX="$(printf '%s' "$SYM" | od -An -tx1 | tr -d ' \n')"
ABSENT_HEX="$(printf '%s' "never-in-this-image" | od -An -tx1 | tr -d ' \n')"
mkdir -p "$WORK/ee/app/ee/packages"
printf 'export const x = "%s";\n' "$SYM" > "$WORK/ee/app/ee/packages/x.js"
{
    echo "FROM $BASE"
    echo "COPY app/ee/packages/x.js /app/ee/packages/x.js"
    echo "RUN rm -rf /app/ee"   # a later whiteout must not hide the earlier layer
} > "$WORK/ee/Dockerfile"
docker build -q -t "$TAG-ee" "$WORK/ee" >/dev/null
rc=0
out="$(python3 -I "$SCAN" "$TAG-ee" --base "$BASE" --skip-entry-check --forbid-path 'app/ee/*' --forbid-bytes-hex "$SYM_HEX" 2>&1)" || rc=$?
check "$rc" "1" "forbidden ee path + symbol make the gate fail"
if grep -qF -- "forbid-path app/ee/*" <<<"$out"; then echo "PASS forbid-path reported"; else echo "FAIL forbid-path not reported"; fails=$((fails + 1)); fi
if grep -qF -- "forbid-bytes" <<<"$out"; then echo "PASS forbid-bytes reported"; else echo "FAIL forbid-bytes not reported"; fails=$((fails + 1)); fi
if grep -qF -- "$SYM" <<<"$out"; then echo "FAIL forbidden bytes printed decoded"; fails=$((fails + 1)); else echo "PASS forbidden bytes never printed decoded"; fi
rc=0
printf 'forbid-path app/ee/*\n# comment\n\nforbid-bytes-hex %s\n' "$SYM_HEX" > "$WORK/rules.patterns"
python3 -I "$SCAN" "$TAG-ee" --base "$BASE" --skip-entry-check --patterns-file "$WORK/rules.patterns" >/dev/null 2>&1 || rc=$?
check "$rc" "1" "--patterns-file applies the same rules"
rc=0
python3 -I "$SCAN" "$TAG-ee" --base "$BASE" --skip-entry-check --require-bytes-hex "$SYM_HEX" >/dev/null 2>&1 || rc=$?
check "$rc" "0" "require-bytes found (in the earlier layer) passes"
rc=0
python3 -I "$SCAN" "$TAG-clean" --base "$BASE" --skip-entry-check --require-bytes-hex "$ABSENT_HEX" >/dev/null 2>&1 || rc=$?
check "$rc" "1" "require-bytes absent is a finding"
rc=0
python3 -I "$SCAN" "$TAG-clean" --base "$BASE" --skip-entry-check --forbid-path 'app/ee/*' --forbid-bytes-hex "$SYM_HEX" >/dev/null 2>&1 || rc=$?
check "$rc" "0" "clean image passes the edition rules"
rc=0
python3 -I "$SCAN" "$TAG-clean" --skip-entry-check --forbid-bytes-hex "zz" >/dev/null 2>&1 || rc=$?
check "$rc" "2" "bad hex fails closed (exit 2)"

if [ "$fails" -gt 0 ]; then
    echo "test-check-image-layers: $fails check(s) failed" >&2
    exit 1
fi
echo "test-check-image-layers: all checks passed"
