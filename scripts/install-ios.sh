#!/bin/bash
# pnpm ios:install: build the companion once through the build queue, then install + launch it on the
# owner's current iPhone. iPads and retired phones are not updated unless the owner asks (2026-12-26); the iPad Pro never.
#   bash scripts/install-ios.sh                      build (queued) and install on every allowed device
#   bash scripts/install-ios.sh --list-targets       print the resolved targets and exit
# Internal modes: --buildq-build (runs inside the queue), --device-install (runs inside a device lease).
# Env: FREDDAI_IOS_DEVICES=<udid|name>,... narrows the targets; FREDDAI_IOS_DEVICE=<udid|name> (legacy, single);
#      FREDDAI_IOS_OWNER_ASKED=1 (only when the owner asked for it in this request) also allows a named iPad mini or retired iPhone;
#      FREDDAI_IOS_SIGNED_BUNDLE=<path> installs an existing signed bundle; FREDDAI_IOS_USE_INSTALLED_MAC=1;
#      FREDDAI_NO_RELAUNCH=1 never quits/relaunches the Mac app (inherited by `pnpm native:install`) and skips the listener restart with a warning;
#      FREDDAI_IOS_CLOUDKIT=1 adds the iCloud/CloudKit entitlements (FREDDAI_CLOUDKIT_CONTAINER, FREDDAI_IOS_CLOUDKIT_ENV=Production|Development); part of the build-queue keys.
#      FREDDAI_BUILDQ_FORCE=1 rebuilds and reinstalls even when the same build is already on the device.
set -euo pipefail
cd "$(dirname "$0")/.."
repo="$PWD"
# Non-login shells may lack cargo, which `tauri ios build` needs for `cargo metadata`.
export PATH="$HOME/.cargo/bin:$PATH"
# Overridable only so tests can print the argv instead of queueing anything.
read -r -a bq <<<"${FREDDAI_BUILDQ_BIN:-python3 $repo/scripts/buildq.py}"
app_bin=/Applications/Freddai.app/Contents/MacOS/freddai-native
bundle_id=com.freddai.companion
archive_app="apps/native/src-tauri/gen/apple/build/freddai-native_iOS.xcarchive/Products/Applications/Freddai.app"
mode="${1:-}"

# ----------------------------------------------------------------------------- device resolution
# Prints one TSV line per target: udid, name, status (ok|unavailable), reason. Exit 4 if there is none.
resolve_targets() {
  python3 -I - <<'PY'
import json, os, re, subprocess, sys
p = subprocess.run(['xcrun', 'devicectl', 'list', 'devices', '--json-output', '-'], capture_output=True, text=True)
if p.returncode != 0:
    print('ERROR: xcrun devicectl list devices failed: ' + (p.stderr.strip() or p.stdout.strip())[:400], file=sys.stderr)
    sys.exit(4)
devs = []
for d in json.loads(p.stdout)['result']['devices']:
    hw, dp, cp = d.get('hardwareProperties', {}), d.get('deviceProperties', {}), d.get('connectionProperties', {})
    if hw.get('reality') != 'physical' or hw.get('deviceType') not in ('iPhone', 'iPad'):
        continue
    market, name = hw.get('marketingName') or '', dp.get('name') or ''
    pro = hw.get('deviceType') == 'iPad' and (re.search(r'ipad\s*pro', market, re.I) or
          (not market and re.search(r'\bpro\b', name, re.I) and not re.search(r'mini', name, re.I)))
    mini = hw.get('deviceType') == 'iPad' and bool(re.search(r'mini', market + ' ' + name, re.I))
    devs.append(dict(udid=hw.get('udid') or d.get('identifier'), ident=d.get('identifier'), name=name or market,
                     market=market, pro=bool(pro), rank=0 if mini else (2 if hw.get('deviceType') == 'iPhone' else 1),
                     paired=cp.get('pairingState') == 'paired', tunnel=cp.get('tunnelState'),
                     devmode=dp.get('developerModeStatus')))
def problem(d):
    if not d['paired']: return 'not paired'
    if d['tunnel'] == 'unavailable': return 'device unavailable (tunnel state unavailable)'
    if d['devmode'] not in (None, 'enabled'): return 'developer mode is ' + str(d['devmode'])
    return ''
# Not updated unless the owner asks (2026-12-26): every iPad, and phones the owner no longer uses.
RETIRED = {'00008140-00144DE80A7B001C'}  # iPhone 16 Pro Max; it shares the name "DiPhone" with the current phone
asked = os.environ.get('FREDDAI_IOS_OWNER_ASKED') == '1'
def held(d): return d['rank'] != 2 or d['udid'] in RETIRED
tokens = [t.strip() for t in (os.environ.get('FREDDAI_IOS_DEVICES', '') + ',' + os.environ.get('FREDDAI_IOS_DEVICE', '')).split(',') if t.strip()]
rows, seen = [], set()
def add(d, reason=None):
    if d['udid'] in seen: return
    seen.add(d['udid'])
    r = reason if reason is not None else problem(d)
    rows.append((d['rank'], d['udid'], d['name'], 'unavailable' if r else 'ok', r))
for t in tokens:
    m = [d for d in devs if t.lower() in (d['udid'].lower(), (d['ident'] or '').lower(), d['name'].lower(), d['market'].lower())]
    if not m:
        print(f"ERROR: requested device '{t}' is not a known physical iPhone/iPad", file=sys.stderr)
        rows.append((9, t, t, 'unavailable', 'unknown device'))
        continue
    for d in m:
        if d['pro']:
            print(f"SKIPPING {d['name']} ({d['udid']}): iPad Pro is excluded from installs by policy", file=sys.stderr)
        elif held(d) and not asked:
            print(f"SKIPPING {d['name']} ({d['market']}, {d['udid']}): the owner stopped updates on this device; it needs FREDDAI_IOS_OWNER_ASKED=1, only when the owner asked for it", file=sys.stderr)
        else:
            add(d)
if not rows:
    if tokens:
        print('No allowed device left in FREDDAI_IOS_DEVICE(S); falling back to the current iPhone.', file=sys.stderr)
    for d in devs:
        if d['paired'] and not d['pro'] and not held(d):
            add(d)
if not rows:
    print('ERROR: no allowed target device: need the current iPhone, paired (iPads and retired phones are not updated unless the owner asks).', file=sys.stderr)
    sys.exit(4)
for r in sorted(rows, key=lambda r: r[0]):
    print('\t'.join(str(x) for x in r[1:]))
PY
}

# Runs `xcrun devicectl ...`, stores its output in $1, returns its exit code.
classify_error_line() { grep -aE 'ERROR:|error:|NSLocalizedDescription|Error Domain|CoreDeviceError' "$1" | head -1 || true; }

# Read-only: is the companion really on the device? (A dedup mark alone is never trusted.)
on_device() { xcrun devicectl --timeout 30 device info apps --device "$1" --bundle-id "$bundle_id" 2>&1 | grep -aqF "$bundle_id"; }

# ----------------------------------------------------------------------------- mode: --listener-step
# Restart the companion listener only if it is not already running the installed build, and never during a live call.
if [ "$mode" = "--listener-step" ]; then
  # FREDDAI_NO_RELAUNCH=1 means "do not disturb the running Mac Freddai": the listener restart is the same kind of disruption, so skip it, loudly.
  if [ "${FREDDAI_NO_RELAUNCH:-}" = "1" ]; then
    echo "WARNING: companion listener restart skipped (FREDDAI_NO_RELAUNCH=1): the Mac Freddai app and its companion listener keep running their OLD build until the next relaunch. The iOS companion installed now may talk to an older listener. Restart later with: bash scripts/install-macos.sh --relaunch && python3 scripts/start-companion.py" >&2
    exit 0
  fi
  # Current = maps the installed executable, or an identical copy of it.
  current="" old="" installed_sha=""
  for pid in $(ps -axo pid=,command= | awk '/\/Contents\/MacOS\/freddai-native --companion-server / {print $1}'); do
    exe="$(lsof -a -p "$pid" -d txt -Fn 2>/dev/null | sed -n 's/^n//p' | grep '/Contents/MacOS/freddai-native$' | head -1 || true)"
    # The background host may spawn the listener from its own cached copy under host-binaries/, so compare content, not just the path.
    if [ "$exe" = "$app_bin" ]; then current="$current$pid "
    elif [ -n "$exe" ] && [ "$(shasum -a 256 "$exe" | cut -d' ' -f1)" = "${installed_sha:=$(shasum -a 256 "$app_bin" | cut -d' ' -f1)}" ]; then current="$current$pid "
    else old="$old$pid "; fi
  done
  if [ -n "$current" ] && [ -z "$old" ]; then
    echo "Companion listener already running the installed build (pid ${current% }); not restarted."
    exit 0
  fi
  call_state="$(python3 -I "$repo/scripts/lib/call-live.py" || true)"
  if [ "${call_state%% *}" = live ] && [ -n "$old$current" ]; then
    echo "WARNING: a live call ($call_state) would drop if the companion listener restarted, so it was NOT restarted: the listener (pid ${old}${current}) keeps running its current build. Restart it after the call: python3 scripts/start-companion.py" >&2
    exit 0
  fi
  python3 scripts/start-companion.py
  exit 0
fi

# ----------------------------------------------------------------------------- mode: --device-install
if [ "$mode" = "--device-install" ]; then
  udid="$2"; name="$3"; app="$4"; sha="$5"
  log="$(mktemp -t freddai-ios-device)"
  result() { echo "RESULT|$1"; exit 0; }
  mark="ios-device-install:$udid"
  if [ "${FREDDAI_BUILDQ_FORCE:-}" != 1 ] && python3 scripts/buildq.py mark check "$mark" "$sha" && on_device "$udid"; then
    result "ALREADY INSTALLED (same build, skipped; app not restarted)"
  fi
  if python3 -I "$repo/scripts/lib/call-live.py" >/dev/null; then
    echo "A voice call is active. Waiting up to 240 s before installing on $name."
    for _ in $(seq 1 24); do
      sleep 10
      if ! python3 -I "$repo/scripts/lib/call-live.py" >/dev/null; then break; fi
    done
    if python3 -I "$repo/scripts/lib/call-live.py" >/dev/null; then
      result "FAILED: a voice call was still active. No install or restart performed."
    fi
  fi
  # The mark is set only once the build is known to be on the device (and launched, or locked so it could not be).
  python3 scripts/buildq.py mark set "$mark" none
  echo "Installing on $name ($udid)..."
  if ! xcrun devicectl --timeout 180 device install app --device "$udid" "$app" >"$log" 2>&1; then
    cat "$log"
    line="$(classify_error_line "$log")"; [ -n "$line" ] || line="$(grep -a . "$log" | tail -1)"
    if grep -aqE '4016|not connected|Timed out|timed out|timeout|unreachable|No route|CoreDeviceError' "$log"; then
      result "FAILED: unreachable: $line"
    fi
    result "FAILED: install: $line"
  fi
  cat "$log"
  if ! xcrun devicectl --timeout 30 device process launch --terminate-existing --device "$udid" "$bundle_id" >"$log" 2>&1; then
    cat "$log"
    if grep -aqE 'Locked|FBSOpenApplicationErrorDomain|SBMainWorkspace|code: 7|Code=7' "$log"; then
      python3 scripts/buildq.py mark set "$mark" "$sha"
      result "INSTALLED, NOT LAUNCHED: device is locked — unlock it and open Freddai"
    fi
    line="$(classify_error_line "$log")"; [ -n "$line" ] || line="$(grep -a . "$log" | tail -1)"
    result "FAILED: installed but launch failed: $line"
  fi
  cat "$log"
  python3 scripts/buildq.py mark set "$mark" "$sha"
  result "INSTALLED"
fi

# ----------------------------------------------------------------------------- mode: --buildq-build
if [ "$mode" = "--buildq-build" ]; then
  : "${FREDDAI_BUILDQ_RUNNER:?--buildq-build must run inside the build queue}"
  # A concurrent fixture build must never poison a device build.
  for v in $(env | sed -n 's/^\(VITE_COMPANION_FIXTURE[A-Za-z0-9_]*\)=.*/\1/p'); do unset "$v"; done
  export VITE_COMPANION_FIXTURE=0
  team="$(python3 -I -c 'import json;print(json.load(open("apps/native/src-tauri/tauri.ios.conf.json"))["bundle"]["iOS"]["developmentTeam"])')"
  echo "::buildq phase ios-init"
  # Regenerate the Xcode project after simulator builds so device signing uses the tracked entitlements.
  pnpm --filter @freddai/native tauri ios init --ci --skip-targets-install
  # FREDDAI_IOS_CLOUDKIT=1 adds the iCloud/CloudKit entitlements (off by default); prints `cloudkit: enabled ...` or `cloudkit: disabled`.
  python3 -I scripts/lib/ios-cloudkit-entitlements.py
  echo "::buildq phase ios-build"
  rm -rf "$(dirname "$(dirname "$(dirname "$archive_app")")")"  # never serve a stale archive if this build fails
  pnpm --filter @freddai/native tauri ios build --debug --ci --export-method debugging --archive-only
  echo "::buildq phase verify"
  fail_verify() { echo "ERROR: built iOS bundle does not match the request: $*" >&2; exit 1; }
  [ -d "$archive_app" ] || fail_verify "$archive_app was not produced"
  codesign --verify --deep --strict "$archive_app" || fail_verify "codesign --verify --deep --strict failed"
  python3 scripts/verify-ios-push.py "$archive_app"
  exe="$archive_app/$(plutil -extract CFBundleExecutable raw "$archive_app/Info.plist")"
  archs="$(lipo -archs "$exe")" || fail_verify "lipo -archs failed for $exe"
  case " $archs " in *" arm64 "*) ;; *) fail_verify "executable archs '$archs' do not include arm64";; esac
  platform="$(vtool -show-build "$exe" | awk '/platform /{print $2; exit}')"
  [ "$platform" = IOS ] || fail_verify "executable platform is '$platform', expected IOS (not IOSSIMULATOR)"
  sign_info="$(codesign -dvv "$archive_app" 2>&1)"
  signed_team="$(printf '%s\n' "$sign_info" | sed -n 's/^TeamIdentifier=//p' | head -1)"
  [ "$signed_team" = "$team" ] || fail_verify "TeamIdentifier '$signed_team' != configured developmentTeam '$team'"
  authority="$(printf '%s\n' "$sign_info" | sed -n 's/^Authority=//p' | head -1)"
  bid="$(plutil -extract CFBundleIdentifier raw "$archive_app/Info.plist")"
  [ "$bid" = "$bundle_id" ] || fail_verify "bundle id '$bid' != $bundle_id"
  # The web assets are embedded from apps/native/dist-ios; a fixture build ships these fixture-only strings
  # (VITE_COMPANION_FIXTURE=1 bundles fixture-client.ts and fixture-scenario.ts, otherwise they are dead code).
  for marker in 'Weekly focus' 'nested-sheets'; do
    if grep -rqaF "$marker" apps/native/dist-ios; then fail_verify "apps/native/dist-ios contains fixture-only string '$marker': this is a fixture build"; fi
  done
  echo "::buildq note team=$signed_team authority=$authority archs=$archs bundle-id=$bid"
  echo "::buildq store $archive_app Freddai.app"
  exit 0
fi

# ----------------------------------------------------------------------------- orchestrator
targets_file="$(mktemp -t freddai-ios-targets)"
resolve_targets >"$targets_file"
if [ "$mode" = "--list-targets" ]; then cat "$targets_file"; exit 0; fi
echo "Target devices:"; sed 's/^/  /' "$targets_file"

bundle="${FREDDAI_IOS_SIGNED_BUNDLE:-}"
build_id="-"; fp="-"
if [ -z "$bundle" ]; then
  # Use the existing Xcode account and development team.
  # The listener lease also serializes the Xcode-account provisioning, which concurrent runs must not interleave.
  "${bq[@]}" lease --resource companion-listener --wait-timeout 300 --hold-timeout 180 --label "companion listener restart" \
    -- bash -c 'python3 scripts/provision-iphone.py >/dev/null'
  if [ "${FREDDAI_IOS_USE_INSTALLED_MAC:-0}" = "1" ]; then
    codesign --verify --deep --strict /Applications/Freddai.app
    if [ "${FREDDAI_NO_RELAUNCH:-}" = "1" ]; then echo "relaunch: skipped (FREDDAI_NO_RELAUNCH=1)"; fi
  else
    pnpm native:install
  fi
  # Concurrent runs must not both restart the listener (the loser died with "did not start"); it is skipped when current.
  "${bq[@]}" lease --resource companion-listener --wait-timeout 300 --hold-timeout 180 --label "companion listener restart" \
    -- bash "$repo/scripts/install-ios.sh" --listener-step
  team="$(python3 -I -c 'import json;print(json.load(open("apps/native/src-tauri/tauri.ios.conf.json"))["bundle"]["iOS"]["developmentTeam"])')"
  json="$(mktemp -t freddai-ios-build).json"
  rc=0
  # Bound rebuildable output, then refuse early instead of filling the disk mid-build (docs/disk-guard.md).
  python3 -I "$repo/scripts/disk-guard.py" cargo >/dev/null || echo "WARNING: disk-guard cargo cleanup failed" >&2
  python3 -I "$repo/scripts/disk-guard.py" require --gb 12 || exit $?
  "${bq[@]}" submit --kind ios-device-build --label "pnpm ios:install" \
    --key profile=debug --key target=aarch64-apple-ios --key export=debugging --key "team=$team" --key fixture=0 \
    --key "cloudkit=${FREDDAI_IOS_CLOUDKIT:-0}:${FREDDAI_CLOUDKIT_CONTAINER:-iCloud.com.freddai.companion}:${FREDDAI_IOS_CLOUDKIT_ENV:-Production}" \
    --resource ios-gen \
    --input crates --input apps/native --input packages --input vendor \
    --input Cargo.toml --input Cargo.lock --input package.json --input pnpm-lock.yaml --input pnpm-workspace.yaml --input tsconfig.base.json \
    --input scripts/install-ios.sh --input scripts/sync-ios-icons.py --input scripts/verify-ios-push.py --input scripts/lib/ios-cloudkit-entitlements.py \
    --input ':(exclude)apps/native/src-tauri/plugins/native-shell/android' \
    --input ':(exclude)apps/native/src-tauri/tauri.android.conf.json' \
    --input ':(exclude)apps/native/vite.android.config.ts' \
    --input ':(exclude)apps/native/show-and-tell' \
    --reuse-max-age 43200 --pin-secs 3000 \
    --json-result "$json" -- bash "$repo/scripts/install-ios.sh" --buildq-build || rc=$?
  if [ "$rc" != 0 ]; then echo "ios:install: the iOS build failed through the queue (exit $rc); nothing was installed." >&2; exit "$rc"; fi
  read -r bundle sha build_id fp ticket < <(python3 -I - "$json" <<'PY'
import json, sys
r = json.load(open(sys.argv[1]))['resolution']
a = [x for x in r.get('artifacts', []) if x['path'].rstrip('/').endswith('/Freddai.app')]
if not a:
    sys.exit('ERROR: the build result has no stored Freddai.app artifact: ' + json.dumps(r.get('artifacts')))
print(a[-1]['path'], a[-1]['sha256'], r.get('build_id') or '-', r.get('fingerprint') or '-', json.load(open(sys.argv[1]))['ticket']['id'])
PY
)
else
  echo "Installing the existing signed iOS bundle at $bundle"
  sha="$(python3 -I -c 'import sys; sys.path.insert(0, "scripts"); import buildq; print(buildq.sha_path(sys.argv[1]))' "$bundle")"
  python3 scripts/verify-ios-push.py "$bundle"
fi
codesign --verify --deep --strict "$bundle"
echo "Bundle: $bundle (sha256 $sha, build $build_id)"

work="$(mktemp -d -t freddai-ios-install)"
i=0; pids=()
while IFS=$'\t' read -r udid name status reason; do
  i=$((i + 1))
  printf '%s\t%s\n' "$udid" "$name" >"$work/$i.dev"
  if [ "$status" != ok ]; then echo "UNAVAILABLE: $reason" >"$work/$i.out"; echo "RESULT|UNAVAILABLE: $reason" >>"$work/$i.out"; continue; fi
  (
    if [ "${FREDDAI_BUILDQ_FORCE:-}" != 1 ] && python3 scripts/buildq.py mark check "ios-device-install:$udid" "$sha" && on_device "$udid"; then
      echo "RESULT|ALREADY INSTALLED (same build, skipped; app not restarted)" >"$work/$i.out"; exit 0
    fi
    "${bq[@]}" lease --resource "device:$udid" --wait-timeout 600 --hold-timeout 420 --label "ios install $name" \
      -- bash "$repo/scripts/install-ios.sh" --device-install "$udid" "$name" "$bundle" "$sha" >"$work/$i.out" 2>&1 \
      || echo "RESULT|FAILED: could not install (lease or installer exit $?): $(grep -a . "$work/$i.out" | tail -1)" >>"$work/$i.out"
  ) &
  pids+=("$!")
done <"$targets_file"
for p in ${pids[@]+"${pids[@]}"}; do wait "$p" || true; done

# The stored build only had to outlive the installs.
if [ -n "${ticket:-}" ]; then "${bq[@]}" unpin "$ticket" || echo "WARNING: could not unpin ticket $ticket (it expires on its own)." >&2; fi

echo
echo "== ios:install per-device logs =="
worst=0
summary=""
for n in $(seq 1 "$i"); do
  IFS=$'\t' read -r udid name <"$work/$n.dev"
  echo "--- $name ($udid)"
  grep -av '^RESULT|' "$work/$n.out" | tail -25 || true
  outcome="$(grep -a '^RESULT|' "$work/$n.out" | tail -1 | cut -d'|' -f2-)"
  [ -n "$outcome" ] || outcome="FAILED: no result reported"
  case "$outcome" in INSTALLED*|"ALREADY INSTALLED"*) ;; *) worst=4;; esac
  summary="$summary$(printf '%s | %s | %s | build %s | sha256 %s | fingerprint %s' "$name" "$udid" "$outcome" "$build_id" "${sha:0:12}" "${fp:0:12}")"$'\n'
done
echo
echo "== ios:install summary =="
printf '%s' "$summary"
[ "$worst" = 0 ] || echo "ios:install: at least one device FAILED or was UNAVAILABLE (exit 4)." >&2
exit "$worst"
