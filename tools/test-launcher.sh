#!/bin/sh
# Behaviour tests for the launcher.
#
#   tools/test-launcher.sh
#   NODE=node LIVE_STATE=/path/to/token.env tools/test-launcher.sh
#
# The launcher is a plain Node script, so the tests only need node. LIVE_STATE
# points at a real state file whose listener is reachable (the interesting
# cases); without it the live-state tests are skipped.
set -u

here=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
repo=$(dirname -- "$here")
LAUNCHER=${LAUNCHER:-$here/dsh-web-url.mjs}
NODE=${NODE:-$(command -v node 2>/dev/null || true)}

pass=0
fail=0
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
trap 'exit 130' INT TERM

ok()  { pass=$((pass + 1)); printf 'ok   %s\n' "$1"; }
bad() { fail=$((fail + 1)); printf 'FAIL %s\n' "$1"; [ $# -gt 1 ] && printf '     %s\n' "$2"; }

# run <cmd...>  ->  RC, OUT (stdout), ERR (stderr)
run() {
  OUT=$("$@" 2>"$tmp/err")
  RC=$?
  ERR=$(cat "$tmp/err")
}

[ -n "$NODE" ] || { echo "node not found in PATH (set NODE=...)" >&2; exit 1; }
[ -f "$LAUNCHER" ] || { echo "missing launcher: $LAUNCHER" >&2; exit 1; }

LIVE=${LIVE_STATE:-}
if [ -z "$LIVE" ]; then
  for cand in "${DSH_HOME:-}/dsh-web-access/token.env" "$HOME/.dsh/dsh-web-access/token.env"; do
    if [ -n "$cand" ] && [ -r "$cand" ]; then LIVE=$cand; break; fi
  done
fi

# ---------------------------------------------------------------- happy path
if [ -n "$LIVE" ] && [ -r "$LIVE" ]; then
  run "$NODE" "$LAUNCHER" --once --state "$LIVE"
  if [ "$RC" = 0 ] && [ "${OUT#dsh web: http}" != "$OUT" ]; then
    ok "banner from the live state file"
  else
    bad "banner from the live state file" "rc=$RC out=$OUT err=$ERR"
  fi

  run "$NODE" "$LAUNCHER" --json --once --state "$LIVE"
  case "$OUT" in
    *'"status":"ok"'*'"verified":true'*) ok "--json --once reports a verified snapshot" ;;
    *) bad "--json --once reports a verified snapshot" "out=$OUT" ;;
  esac

  run "$NODE" "$LAUNCHER" --check --state "$LIVE"
  if [ "$RC" = 0 ] && [ "$(printf '%s' "$OUT" | grep -c '^ok')" -ge 6 ]; then
    ok "--check passes on the live state file"
  else
    bad "--check passes on the live state file" "rc=$RC out=$OUT"
  fi

  run "$NODE" "$LAUNCHER" --host 127.0.0.1 --port 0 --no-open --once --state "$LIVE"
  if [ "$RC" = 0 ] && [ "${OUT#dsh web: http}" != "$OUT" ]; then
    ok "appended dsh web flags are ignored"
  else
    bad "appended dsh web flags are ignored" "rc=$RC err=$ERR"
  fi
else
  echo "skip: no live state file (set LIVE_STATE=/path/to/token.env)"
fi

# --------------------------------------------------------------- failure modes
cat > "$tmp/stale.env" <<'EOF'
DSH_WEB_PID=1
DSH_WEB_PORT=3080
DSH_WEB_URL='http://127.0.0.1:3080/?token=deadbeefdeadbeef'
DSH_WEB_TOKEN='deadbeefdeadbeef'
EOF
run "$NODE" "$LAUNCHER" --state "$tmp/stale.env" --timeout 2
[ "$RC" = 3 ] && ok "stale token exits 3" || bad "stale token exits 3" "rc=$RC err=$ERR"

run "$NODE" "$LAUNCHER" --state "$tmp/missing.env" --timeout 2
[ "$RC" = 2 ] && ok "missing state file exits 2" || bad "missing state file exits 2" "rc=$RC err=$ERR"

run "$NODE" "$LAUNCHER" --bogus --once
[ "$RC" = 1 ] && ok "unknown option exits 1" || bad "unknown option exits 1" "rc=$RC"

run "$NODE" "$LAUNCHER" --interval 0
[ "$RC" = 1 ] && ok "invalid --interval exits 1" || bad "invalid --interval exits 1" "rc=$RC"

run "$NODE" "$LAUNCHER" --version
case "$OUT" in dsh-web-url*) ok "--version prints a build id" ;; *) bad "--version prints a build id" "out=$OUT" ;; esac

run "$NODE" "$LAUNCHER" --help
case "$OUT" in *Usage*) ok "--help prints usage" ;; *) bad "--help prints usage" ;; esac

# ----------------------------------------------------------------- discovery
mkdir -p "$tmp/mnt/c/Users/alice/.dsh/dsh-web-access" "$tmp/home/.dsh/dsh-web-access"
if [ -n "$LIVE" ] && [ -r "$LIVE" ]; then
  cp "$LIVE" "$tmp/mnt/c/Users/alice/.dsh/dsh-web-access/token.env"
  run env -u DSH_HOME HOME="$tmp/home" DSH_WEB_SEARCH_ROOTS="$tmp/mnt/c" \
    "$NODE" "$LAUNCHER" --once --timeout 5
  if [ "$RC" = 0 ] && [ "${OUT#dsh web: http}" != "$OUT" ]; then
    ok "discovers /mnt/<drive>/Users/*/.dsh and probes it"
  else
    bad "discovers /mnt/<drive>/Users/*/.dsh and probes it" "rc=$RC err=$ERR"
  fi

  # An explicit --state must win over discovery.
  run env -u DSH_HOME HOME="$tmp/home" DSH_WEB_SEARCH_ROOTS="$tmp/mnt/c" \
    "$NODE" "$LAUNCHER" --once --state "$LIVE"
  [ "$RC" = 0 ] && ok "--state beats discovery" || bad "--state beats discovery" "rc=$RC err=$ERR"

  # --dsh-home is the DSH_HOME shortcut.
  cp "$LIVE" "$tmp/home/.dsh/dsh-web-access/token.env"
  run "$NODE" "$LAUNCHER" --once --dsh-home "$tmp/home/.dsh" --timeout 5
  [ "$RC" = 0 ] && ok "--dsh-home finds the state file" || bad "--dsh-home finds the state file" "rc=$RC err=$ERR"
fi

# ------------------------------------------------------------------ watchdog
if [ -n "$LIVE" ] && [ -r "$LIVE" ]; then
  cp "$LIVE" "$tmp/rotate.env"
  (
    sleep 2
    sed -i "s|^DSH_WEB_URL=.*|DSH_WEB_URL='http://127.0.0.1:3080/?token=rotated0000'|" "$tmp/rotate.env"
  ) &
  worker=$!
  start=$(date +%s)
  "$NODE" "$LAUNCHER" --state "$tmp/rotate.env" --interval 1 >"$tmp/rot.out" 2>"$tmp/rot.err"
  rc=$?
  end=$(date +%s)
  wait "$worker" 2>/dev/null || true
  elapsed=$((end - start))
  if [ "$rc" = 0 ] && [ "$elapsed" -le 6 ]; then
    ok "watchdog exits 0 when the instance rotates (${elapsed}s)"
  else
    bad "watchdog exits 0 when the instance rotates" "rc=$rc elapsed=${elapsed}s"
  fi
fi

# -------------------------------------------------------------------- summary
printf '\n%d passed, %d failed\n' "$pass" "$fail"
[ "$fail" = 0 ]
