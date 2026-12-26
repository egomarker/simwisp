#!/bin/bash
set -euo pipefail
[[ "$(uname -s)" == Darwin ]] || { echo 'Metro tests run on macOS.' >&2; exit 1; }
: "${NODE:=node}"
source Tests/fixture.sh
root=$(mktemp -d "${TMPDIR:-/tmp}/simwisp-metro-fixture.XXXXXX")
pid=''; metro_pid=''
cleanup(){
 if [[ -n "$pid" ]] && kill -0 "$pid" 2>/dev/null; then kill -TERM "$pid"; wait "$pid" || true; fi
 if [[ -n "$metro_pid" ]] && kill -0 "$metro_pid" 2>/dev/null; then kill -TERM "$metro_pid"; wait "$metro_pid" || true; fi
 if [[ -n "${TEST_OUTPUT:-}" ]]; then mkdir -p "$TEST_OUTPUT"; cp "$root"/*.json "$root"/*.png "$root"/*.log "$TEST_OUTPUT"/ 2>/dev/null || true; fi
 rm -rf "$root"
}
trap cleanup EXIT
"$NODE" Tests/Metro/retention.mjs
"$NODE" Tests/Metro/policy.mjs
"$NODE" Tests/Metro/fake-metro.mjs > "$root/metro.log" 2>&1 & metro_pid=$!
wait_for_fixture "$metro_pid" "$root/metro.log" 'Owned fake Metro ready: '
SIMWISP_TEST_METRO_PORT=$(sed -n 's/^Owned fake Metro ready: \([0-9][0-9]*\)$/\1/p' "$root/metro.log")
export SIMWISP_TEST_METRO_PORT
sources=();for file in Sources/*.swift;do [[ "$file" == Sources/SimwispApp.swift ]] || sources+=("$file");done
xcrun swiftc -swift-version 5 -O Tests/FixturePort.swift "${sources[@]}" Tests/Metro/Service/main.swift -o "$root/service"
cp -R Resources/Web "$root/Web"
if [[ -n "${METRO_SOURCE_BASELINE:-}" ]]; then cp "$METRO_SOURCE_BASELINE/Resources/Web/js/metro-console.js" "$root/Web/js/metro-console-before.js"; fi
choose_service_port
"$root/service" "$root" > "$root/service.log" 2>&1 & pid=$!
wait_for_fixture "$pid" "$root/service.log" 'Isolated Metro service ready'
NODE_EXTRA_CA_CERTS="$root/tls/root.pem" "$NODE" Tests/Metro/review.mjs "$root"
