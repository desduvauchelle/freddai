#!/bin/bash
# pnpm native:install: build + sign + install /Applications/Freddai.app through the build queue, then relaunch it.
#   bash scripts/install-macos.sh               queue the build/sign/install, then relaunch (unless FREDDAI_NO_RELAUNCH=1)
#   bash scripts/install-macos.sh --relaunch [--dry-run]   only the relaunch step (--dry-run prints the decision, touches nothing)
# The build/install runs in "runner mode" (FREDDAI_BUILDQ_RUNNER set by the queue). Relaunch is a separate step so that
# waiting for a call never counts against the build and N batched waiters cause one relaunch.
set -euo pipefail
cd "$(dirname "$0")/.."
repo="$PWD"
mode="${1:-}"
# Non-login shells may lack cargo and the corepack pnpm shim.
export PATH="$HOME/.cargo/bin:$PATH"
# Overridable only so tests can print the argv instead of queueing anything.
read -r -a bq <<<"${FREDDAI_BUILDQ_BIN:-python3 $repo/scripts/buildq.py}"
app_bin=/Applications/Freddai.app/Contents/MacOS/freddai-native

# Resolve the Developer ID identity: an explicit FREDDAI_SIGNING_IDENTITY, or the only one available.
# Prints "<sha1-or-name>\t<common name>" (common name empty if the keychain does not list it).
resolve_identity() {
  local identity="${FREDDAI_SIGNING_IDENTITY:-}" list cn=""
  if [ -z "$identity" ]; then
    identity="$(security find-identity -v -p codesigning | awk '/"Developer ID Application:/ {print $2}')"
    if [ "$(printf '%s\n' "$identity" | wc -w | tr -d ' ')" != "1" ]; then
      echo 'Set FREDDAI_SIGNING_IDENTITY to the intended Developer ID identity.' >&2
      return 1
    fi
  fi
  list="$(security find-identity -v -p codesigning || true)"
  cn="$(printf '%s\n' "$list" | awk -v id="$identity" 'index($0, id) { if (match($0, /"[^"]*"/)) { print substr($0, RSTART+1, RLENGTH-2); exit } }')"
  printf '%s\t%s\n' "$identity" "$cn"
}

# Optional Developer ID provisioning profile that enables CloudKit phone push. Absent = build exactly as before.
profile_path() { printf '%s' "${FREDDAI_MAC_PROVISIONING_PROFILE:-$HOME/Library/Application Support/com.freddai.desktop/signing/com.freddai.desktop.provisionprofile}"; }
profile_hash() { local f; f="$(profile_path)"; if [ -f "$f" ]; then shasum -a 256 "$f" | cut -c1-16; else echo none; fi; }

# Match the process name, not the command line: agent CLIs carry the freddai-native path in their args.
# -a: BSD pgrep skips its own ancestors, and installs usually run from inside a Freddai session.
window_pids() { for p in $(pgrep -a -x freddai-native); do ps -o command= -p "$p" | grep -Eq ' --(host|companion-server|companion-relay|companion-tailscale|watch-process|mcp|freddai-preview-supervise)( |$)' || echo "$p"; done; }
# The executable path a process actually mapped (a window started before an install maps the moved-aside backup path).
mapped_exe() { lsof -a -p "$1" -d txt -Fn 2>/dev/null | sed -n 's/^n//p' | grep '/Contents/MacOS/freddai-native$' | head -1 || true; }

# ---------------------------------------------------------------------------------------------
# Relaunch mode (runs under the mac-relaunch lease started by the outer mode).
# ---------------------------------------------------------------------------------------------
# Reads "pid<TAB>mapped-exe" lines on stdin; prints `already <pids>` if every window runs $app_bin, else `relaunch`.
relaunch_decision() {
  local pid path any="" stale=""
  while IFS=$'\t' read -r pid path; do
    [ -n "$pid" ] || continue
    if [ "$path" = "$app_bin" ]; then any="$any$pid "; else stale="$stale$pid "; fi
  done
  if [ -n "$any" ] && [ -z "$stale" ]; then echo "already ${any% }"; else echo relaunch; fi
}

if [ "$mode" = "--relaunch" ]; then
  dry=0; [ "${2:-}" = "--dry-run" ] && dry=1
  say() { if [ "$dry" = 1 ]; then echo "DRY RUN: would $*"; else echo "$*"; fi; }
  rows="$(for p in $(window_pids); do printf '%s\t%s\n' "$p" "$(mapped_exe "$p")"; done)"
  decision="$(printf '%s\n' "$rows" | relaunch_decision)"
  case "$decision" in
    already*)
      echo "Freddai window already runs the installed build (pid ${decision#already }); not relaunched."
      echo "relaunch: not needed"; exit 0;;
  esac
  call_wait="${FREDDAI_RELAUNCH_CALL_WAIT_SECS:-1200}"
  poll="${FREDDAI_RELAUNCH_CALL_POLL_SECS:-30}"
  call_state="$(python3 -I "$repo/scripts/lib/call-live.py" || true)"
  echo "Call state: $call_state"
  if [ "${call_state%% *}" = live ]; then
    if [ "$dry" = 1 ]; then echo "DRY RUN: a call is live; would wait up to $call_wait s, then exit 3 if it is still live."; exit 0; fi
    echo "A voice call is active; waiting up to $call_wait s for it to end before relaunching (status every $poll s)..."
    waited=0
    while python3 -I "$repo/scripts/lib/call-live.py" >/dev/null && [ "$waited" -lt "$call_wait" ]; do
      sleep "$poll"; waited=$((waited + poll))
      if python3 -I "$repo/scripts/lib/call-live.py" >/dev/null; then echo "Still in a call ($waited s of $call_wait s waited)..."; fi
    done
    if python3 -I "$repo/scripts/lib/call-live.py" >/dev/null; then
      echo "ERROR: a Mac voice call is still active, so the new build IS installed at /Applications/Freddai.app but the running window still shows the OLD build and was NOT relaunched. After the call, quit Freddai and run: open /Applications/Freddai.app" >&2
      echo "relaunch: FAILED (call still active; new build installed, window still old)"; exit 3
    fi
  fi
  if [ -n "$(window_pids)" ]; then
    say 'quit the running Freddai app window, then open /Applications/Freddai.app'
    [ "$dry" = 1 ] && exit 0
    osascript -e 'tell application id "com.freddai.desktop" to quit' || true
    for _ in $(seq 1 60); do [ -z "$(window_pids)" ] && break; sleep 0.5; done
    if [ -n "$(window_pids)" ]; then
      echo "ERROR: Freddai did not quit within 30s (pids: $(window_pids | tr '\n' ' ')). Quit it yourself, then run: open /Applications/Freddai.app" >&2
      echo "relaunch: FAILED (window did not quit)"; exit 1
    fi
  else
    say 'open /Applications/Freddai.app (no window is running)'
    [ "$dry" = 1 ] && exit 0
  fi
  # Do not leak build variables into the relaunched app and the agents it spawns.
  scrub=(-u FREDDAI_INSTALL_SERIALIZED -u FREDDAI_IOS_DEVICE -u FREDDAI_IOS_DEVICES -u FREDDAI_SIM_DEVICE -u FREDDAI_NO_RELAUNCH -u FREDDAI_SIGNING_IDENTITY -u FREDDAI_CODESIGN_TIMESTAMP -u FREDDAI_LOCAL_BUILD)
  while IFS= read -r name; do
    case "$name" in FREDDAI_BUILDQ_*|VITE_COMPANION_FIXTURE*) scrub+=(-u "$name");; esac
  done < <(env | sed -n 's/^\([A-Za-z_][A-Za-z0-9_]*\)=.*/\1/p')
  env "${scrub[@]}" open /Applications/Freddai.app
  for _ in $(seq 1 30); do [ -n "$(window_pids)" ] && break; sleep 0.5; done
  if [ -z "$(window_pids)" ]; then echo 'ERROR: Freddai did not start after relaunch.' >&2; echo "relaunch: FAILED (no window after open)"; exit 1; fi
  echo "Relaunched Freddai (pid $(window_pids | tr '\n' ' '))"
  echo "relaunch: done (pid $(window_pids | tr '\n' ' '))"
  exit 0
fi

# ---------------------------------------------------------------------------------------------
# Outer mode: queue the build/sign/install, then relaunch once.
# ---------------------------------------------------------------------------------------------
if [ -z "${FREDDAI_BUILDQ_RUNNER:-}" ]; then
  if ! command -v pnpm >/dev/null; then
    shim="$(mktemp -d)"
    corepack enable --install-directory "$shim"
    export PATH="$shim:$PATH"
  fi
  resolved="$(resolve_identity)" || exit 1
  FREDDAI_SIGNING_IDENTITY="${resolved%%$'\t'*}"
  export FREDDAI_SIGNING_IDENTITY
  host="$(rustc -vV | awk '/^host:/ {print $2}')"
  [ -n "$host" ] || { echo 'Could not read the host triple from rustc -vV.' >&2; exit 1; }
  rc=0
  # Bound rebuildable output, then refuse early instead of filling the disk mid-build (docs/disk-guard.md).
  python3 -I "$repo/scripts/disk-guard.py" cargo >/dev/null || echo "WARNING: disk-guard cargo cleanup failed" >&2
  python3 -I "$repo/scripts/disk-guard.py" require --gb 12 || exit $?
  "${bq[@]}" submit --kind macos-install --label "pnpm native:install" \
    --key profile=release --key "target=$host" --key "signing=$FREDDAI_SIGNING_IDENTITY" \
    --key "timestamp=${FREDDAI_CODESIGN_TIMESTAMP:-1}" --key "cloudkit-profile=$(profile_hash)" \
    --resource cargo-release --resource mac-bundle --resource mac-install \
    --input crates --input apps/native --input packages --input vendor \
    --input Cargo.toml --input Cargo.lock --input package.json --input pnpm-lock.yaml --input pnpm-workspace.yaml --input tsconfig.base.json \
    --input scripts/install-macos.sh --input scripts/lib/call-live.py --input scripts/build-whatsapp.sh --input scripts/build-computer-use.sh --input scripts/build-show-and-tell.sh \
    --input ':(exclude)apps/native/src-tauri/plugins/native-shell/ios' \
    --input ':(exclude)apps/native/src-tauri/plugins/native-shell/android' \
    --input ':(exclude)apps/native/src-tauri/ios-template' \
    --input ':(exclude)apps/native/src-tauri/ios-widgets' \
    --input ':(exclude)apps/native/src-tauri/tauri.ios.conf.json' \
    --input ':(exclude)apps/native/src-tauri/tauri.android.conf.json' \
    --input ':(exclude)apps/native/vite.ios.config.ts' \
    --input ':(exclude)apps/native/vite.android.config.ts' \
    -- bash "$repo/scripts/install-macos.sh" || rc=$?
  if [ "$rc" != 0 ]; then echo "native:install: the build/install failed through the queue (exit $rc); nothing was relaunched." >&2; exit "$rc"; fi
  if [ "${FREDDAI_NO_RELAUNCH:-}" = "1" ]; then echo "relaunch: skipped (FREDDAI_NO_RELAUNCH=1)"; exit 0; fi
  call_wait="${FREDDAI_RELAUNCH_CALL_WAIT_SECS:-1200}"
  log="$(mktemp -t freddai-relaunch)"
  set +e
  "${bq[@]}" lease --resource mac-relaunch --wait-timeout "$((call_wait + 300))" --hold-timeout "$((call_wait + 180))" --label "relaunch Freddai" \
    -- bash "$repo/scripts/install-macos.sh" --relaunch 2>&1 | tee "$log"
  rc="${PIPESTATUS[0]}"
  set -e
  if [ "$rc" != 0 ] && ! grep -q '^relaunch: ' "$log"; then echo "relaunch: FAILED (relaunch step exit $rc; the new build IS installed)"; fi
  exit "$rc"
fi

# ---------------------------------------------------------------------------------------------
# Runner mode (FREDDAI_BUILDQ_RUNNER set by the queue): the real build, sign and install.
# ---------------------------------------------------------------------------------------------
if ! command -v pnpm >/dev/null; then
  shim="$(mktemp -d)"
  corepack enable --install-directory "$shim"
  export PATH="$shim:$PATH"
fi
# A leaked fixture env must never be built into the signed Mac app.
for v in $(env | sed -n 's/^\(VITE_COMPANION_FIXTURE[A-Za-z0-9_]*\)=.*/\1/p'); do unset "$v"; done

# Transition safety: copies of this script from before the queue existed serialize on target/.native-install.lock.
# A helper process holds it (children of this script never inherit the fd) and is killed on exit. Bounded wait.
mkdir -p target
lock_ready="$(mktemp -t freddai-lock-ready)"; rm -f "$lock_ready"
python3 -I - "$repo/target/.native-install.lock" "$lock_ready" "$$" <<'PY' >/dev/null &
import fcntl, os, subprocess, sys, time
path, ready, parent = sys.argv[1], sys.argv[2], int(sys.argv[3])
f = open(path, 'a')
deadline = time.time() + 600
while True:
    try:
        fcntl.flock(f, fcntl.LOCK_EX | fcntl.LOCK_NB)
        state = 'locked'
        break
    except OSError:
        if time.time() > deadline:
            holders = subprocess.run(['lsof', '-t', path], capture_output=True, text=True).stdout.split()
            print('WARNING: legacy install lock %s still held after 600 s by pid(s) %s; proceeding WITHOUT it.' % (path, ' '.join(holders) or '?'), file=sys.stderr, flush=True)
            state = 'timeout'
            break
        time.sleep(1)
open(ready, 'w').write(state)
while True:
    try:
        os.kill(parent, 0)
    except OSError:
        break
    time.sleep(2)
PY
lock_pid=$!
trap 'kill "$lock_pid" 2>/dev/null || true' EXIT
until [ -e "$lock_ready" ]; do
  kill -0 "$lock_pid" 2>/dev/null || { echo "ERROR: the install-lock helper died before reporting." >&2; exit 1; }
  sleep 1
done

fingerprint="${FREDDAI_BUILDQ_FINGERPRINT:?FREDDAI_BUILDQ_FINGERPRINT is not set; run this through pnpm native:install}"
app_src=target/release/bundle/macos/Freddai.app

echo "::buildq phase build"
# Marks this as a local build: the in-app updater stays quiet about published releases.
FREDDAI_LOCAL_BUILD=1 pnpm --filter @freddai/native tauri build --bundles app
echo "::buildq release cargo-release"
# Stamp the build before signing so the signature seals it.
build_sha="$(git rev-parse --short HEAD)"
if [ -n "$(git status --porcelain)" ]; then build_sha="$build_sha-dirty"; fi
printf '%s\n' "$build_sha" > "$app_src/Contents/Resources/build-sha"
printf '%s\n' "$fingerprint" > "$app_src/Contents/Resources/buildq-fingerprint"
echo "Build: $build_sha"
echo "::buildq phase sign"
resolved="$(resolve_identity)" || exit 1
identity="${resolved%%$'\t'*}"
identity_cn="${resolved#*$'\t'}"
# FREDDAI_CODESIGN_TIMESTAMP=0 drops the Apple timestamp for a local install when
# timestamp.apple.com is unreachable. Loud on purpose: never use it for distribution.
ts="--timestamp"
if [ "${FREDDAI_CODESIGN_TIMESTAMP:-1}" = "0" ]; then ts="--timestamp=none"; echo 'WARNING: signing WITHOUT a timestamp (FREDDAI_CODESIGN_TIMESTAMP=0); local install only.' >&2; fi
codesign --force --options runtime $ts --identifier com.freddai.computer --sign "$identity" "$app_src/Contents/Resources/computer-use/Freddai Computer.app"
codesign --force --options runtime $ts --identifier com.freddai.showandtell --sign "$identity" "$app_src/Contents/Resources/show-and-tell/Freddai Show and Tell.app"
# CloudKit phone push: with a Developer ID provisioning profile, embed it and sign with the profile's own iCloud values.
ents=apps/native/src-tauri/Entitlements.plist
profile="$(profile_path)"
if [ -f "$profile" ]; then
  [ -n "$identity_cn" ] || { echo "ERROR: cannot verify the provisioning profile: signing identity '$identity' is not listed by 'security find-identity'." >&2; exit 1; }
  work="$(mktemp -d)"
  trap 'kill "$lock_pid" 2>/dev/null || true; rm -rf "$work"' EXIT
  security cms -D -i "$profile" > "$work/profile.plist" || { echo "ERROR: cannot decode provisioning profile $profile" >&2; exit 1; }
  profile_info="$(python3 -I - "$work/profile.plist" "$ents" "$work/entitlements.plist" "$identity_cn" "${FREDDAI_CLOUDKIT_CONTAINER:-iCloud.com.freddai.companion}" <<'PY'
import datetime, plistlib, re, sys
profile_path, base_path, out_path, cn, container = sys.argv[1:6]
def fail(msg):
    print("ERROR: provisioning profile: " + msg, file=sys.stderr); sys.exit(1)
p = plistlib.load(open(profile_path, "rb"))
m = re.search(r"\(([A-Z0-9]{10})\)$", cn)
if not m: fail("cannot read the team id from the signing identity '%s'" % cn)
team = m.group(1)
if team not in p.get("TeamIdentifier", []): fail("TeamIdentifier %s does not include the signing team %s" % (p.get("TeamIdentifier"), team))
exp = p.get("ExpirationDate")
if exp and exp < datetime.datetime.now(exp.tzinfo): fail("expired on %s" % exp)
ents = p.get("Entitlements", {})
if ents.get("com.apple.application-identifier") != team + ".com.freddai.desktop":
    fail("application-identifier is %r, expected %s.com.freddai.desktop" % (ents.get("com.apple.application-identifier"), team))
ids = ents.get("com.apple.developer.icloud-container-identifiers")
if not ids: fail("it has no com.apple.developer.icloud-container-identifiers (enable iCloud/CloudKit on the App ID)")
if container not in ids: fail("container %s is not in %s" % (container, ids))
services = ents.get("com.apple.developer.icloud-services")
if not isinstance(services, list) or "CloudKit" not in services: services = ["CloudKit"]
merged = plistlib.load(open(base_path, "rb"))
merged["com.apple.application-identifier"] = ents["com.apple.application-identifier"]
merged["com.apple.developer.team-identifier"] = ents.get("com.apple.developer.team-identifier", team)
merged["com.apple.developer.icloud-container-identifiers"] = ids
merged["com.apple.developer.icloud-services"] = services
env = ents.get("com.apple.developer.icloud-container-environment", "Production")
merged["com.apple.developer.icloud-container-environment"] = env
plistlib.dump(merged, open(out_path, "wb"))
print("%s\t%s" % (p.get("Name", "?"), container))
PY
)" || exit 1
  cp "$profile" "$app_src/Contents/embedded.provisionprofile"
  ents="$work/entitlements.plist"
  echo "cloudkit: enabled profile=${profile_info%%$'\t'*} container=${profile_info#*$'\t'}"
else
  echo "cloudkit: disabled (no provisioning profile)"
fi
codesign --force --options runtime --entitlements "$ents" $ts --identifier com.freddai.desktop --sign "$identity" "$app_src"

# Verify the artifact is what was requested before it replaces /Applications/Freddai.app.
fail_verify() { echo "ERROR: built bundle does not match the request: $*" >&2; exit 1; }
codesign --verify --deep --strict "$app_src" || fail_verify "codesign --verify --deep --strict failed for $app_src"
sign_info="$(codesign -d --verbose=4 "$app_src" 2>&1)" || fail_verify "codesign -d failed for $app_src"
[ -n "$identity_cn" ] || fail_verify "signing identity '$identity' is not listed by 'security find-identity -v -p codesigning', cannot compare the Authority"
printf '%s\n' "$sign_info" | grep -qxF "Authority=$identity_cn" || fail_verify "signature Authority lines do not include requested identity '$identity_cn' (requested $identity). Got: $(printf '%s\n' "$sign_info" | grep '^Authority=' | tr '\n' ';')"
team="$(printf '%s\n' "$sign_info" | sed -n 's/^TeamIdentifier=//p' | head -1)"
cn_team="$(printf '%s\n' "$identity_cn" | sed -n 's/.*(\([A-Z0-9]\{10\}\))$/\1/p')"
if [ -n "$cn_team" ] && [ "$team" != "$cn_team" ]; then fail_verify "TeamIdentifier '$team' does not match the identity's team '$cn_team'"; fi
host_arch="$(rustc -vV | awk '/^host:/ {print $2}' | cut -d- -f1)"
[ "$host_arch" = aarch64 ] && host_arch=arm64
archs="$(lipo -archs "$app_src/Contents/MacOS/freddai-native")" || fail_verify "lipo -archs failed for freddai-native"
case " $archs " in *" $host_arch "*) ;; *) fail_verify "freddai-native archs '$archs' do not include the host arch '$host_arch'";; esac
stamped="$(cat "$app_src/Contents/Resources/buildq-fingerprint" 2>/dev/null || true)"
[ "$stamped" = "$fingerprint" ] || fail_verify "stamped fingerprint '$stamped' != requested '$fingerprint'"
echo "::buildq note signing=$identity_cn team=$team archs=$archs build-sha=$build_sha"

echo "::buildq commit"
echo "::buildq phase install"
python3 - <<'PY'
import os, shutil, subprocess, tempfile, sys
from pathlib import Path
source=Path('target/release/bundle/macos/Freddai.app').resolve()
dest=Path('/Applications/Freddai.app')
# Launch Services can use even a failed copy in /Applications as the privacy alert name.
with tempfile.TemporaryDirectory(prefix='freddai-stage-') as directory:
    stage=Path(directory)/dest.name
    if stage.parent.stat().st_dev != dest.parent.stat().st_dev:
        sys.exit("Install requires a temporary directory on the Applications volume")
    subprocess.run(['ditto',str(source),str(stage)],check=True)
    subprocess.run(['codesign','--verify','--deep','--strict',str(stage)],check=True)
    # Moving a live caller into a backup changes the executable path seen by nehelper.
    check=subprocess.run([sys.executable,'-I','scripts/lib/call-live.py'],capture_output=True,text=True)
    if check.returncode == 0:
        sys.exit("Active call: Freddai was not replaced. Retry native:install after the call.")
    if check.returncode != 1 or check.stdout.strip() not in ('none','stale'):
        sys.exit(f"Cannot verify call state, install stopped: {check.stderr}")
    backup=Path(tempfile.mkdtemp(prefix='freddai-install-backup-'))/dest.name
    if dest.exists(): os.rename(dest,backup)
    try: os.rename(stage,dest)
    except Exception:
        if backup.exists(): os.rename(backup,dest)
        raise
subprocess.run(['codesign','--verify','--deep','--strict','--verbose=2',str(dest)],check=True)
print('Installed:',dest)
print('Previous bundle preserved:',backup)
# Keep one rollback copy. Only backups marked by this script are removed, and never one a process still runs from.
(backup.parent/'.freddai-install-backup').touch()
used=subprocess.run(['lsof','-n','-P','-d','txt','-Fn'],capture_output=True,text=True,errors='replace').stdout
for old in backup.parent.parent.glob('freddai-install-backup-*'):
    if old==backup.parent or not (old/'.freddai-install-backup').is_file() or not used or old.name in used: continue
    shutil.rmtree(old,ignore_errors=True)
    print('Removed older rollback copy:' if not old.exists() else 'WARNING: could not remove',old)
# Report each running process once, by role, with the executable it actually mapped.
# pgrep -f misses the long host-binaries path, so scan ps instead.
pids=[l.split(None,1)[0] for l in subprocess.run(['ps','-axo','pid=,command='],capture_output=True,text=True).stdout.splitlines() if '/Contents/MacOS/freddai-native' in l]
current=str(dest/'Contents/MacOS/freddai-native')
for pid in pids:
    args=subprocess.run(['ps','-o','command=','-p',pid],capture_output=True,text=True).stdout
    role='background host (self-upgrades when idle)' if ' --host ' in args else 'companion server' if '--companion-server' in args else 'agent watcher' if '--watch-process' in args else 'app window'
    out=subprocess.run(['lsof','-a','-p',pid,'-d','txt','-Fn'],capture_output=True,text=True).stdout
    path=next((s[1:] for s in out.splitlines() if s.startswith('n') and s.endswith('/Contents/MacOS/freddai-native')),'?')
    print(f'Running {role} (pid {pid}):', 'current build' if path==current else f'older build {path}')
    if role=='app window' and path!=current:
        print('RESTART REQUIRED: save your draft, quit Freddai, then reopen /Applications/Freddai.app.')
PY
# Cached host copies share the bundle id; make LaunchServices resolve only /Applications.
LSREGISTER=/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister
for cached in "$HOME/Library/Application Support/com.freddai.desktop/host-binaries/"*.app; do
  [ -e "$cached" ] || continue
  "$LSREGISTER" -u "$cached" || echo "WARNING: lsregister -u failed for $cached" >&2
done
"$LSREGISTER" -f /Applications/Freddai.app
# Runs after the -f above: registering /Applications/Freddai.app can re-register its hidden sibling.
# A staging copy left behind by an interrupted install also shares the bundle id. After LaunchServices
# rebuilds its database (e.g. a WindowServer crash) it can win the lookup; unregister it, never delete it here.
for leftover in /Applications/.Freddai-update-*.app; do
  [ -e "$leftover" ] || continue
  echo "WARNING: leftover staging bundle $leftover (from an interrupted install); unregistering it from LaunchServices" >&2
  "$LSREGISTER" -u "$leftover" || echo "WARNING: lsregister -u failed for $leftover" >&2
done
# NSWorkspace lookup, not AppleScript `path to application id`: that form sends an Apple Event and hung for 120 s
# (-1712, for any app) on 2026-12-18, failing an install that had already succeeded.
resolved_app="$(osascript -l JavaScript -e 'ObjC.import("AppKit"); $.NSWorkspace.sharedWorkspace.URLForApplicationWithBundleIdentifier("com.freddai.desktop").path.js')/"
if [ "$resolved_app" != "/Applications/Freddai.app/" ]; then
  echo "ERROR: bundle id com.freddai.desktop resolves to '$resolved_app', expected /Applications/Freddai.app/" >&2
  exit 1
fi
echo "Bundle id resolves to: $resolved_app"
echo "Installed build: $(cat /Applications/Freddai.app/Contents/Resources/build-sha)"
echo "::buildq artifact /Applications/Freddai.app/Contents/MacOS/freddai-native"
echo "::buildq artifact /Applications/Freddai.app/Contents/Resources/build-sha"
echo "::buildq artifact /Applications/Freddai.app/Contents/Resources/buildq-fingerprint"
echo "::buildq release mac-bundle"
