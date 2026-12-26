#!/bin/bash
set -euo pipefail
: "${NODE:=node}"
source Tests/fixture.sh
root=$(mktemp -d "${TMPDIR:-/tmp}/simwisp-tls-tests.XXXXXX")
pid=''
cleanup(){
 if [[ -n "$pid" ]] && kill -0 "$pid" 2>/dev/null; then kill -TERM "$pid"; wait "$pid" || true; fi
 if [[ -n "${TEST_OUTPUT:-}" ]]; then mkdir -p "$TEST_OUTPUT"; cp "$root"/tls-review.json "$root"/service.log "$TEST_OUTPUT"/ 2>/dev/null || true; fi
 rm -rf "$root"
}
trap cleanup EXIT
sources=()
for file in Sources/*.swift; do [[ "$file" == Sources/SimwispApp.swift ]] || sources+=("$file"); done
xcrun swiftc -swift-version 5 -O Tests/FixturePort.swift "${sources[@]}" Tests/TLS/main.swift -o "$root/service"
cp -R Resources/Web "$root/Web"
choose_service_port
"$root/service" "$root" > "$root/service.log" 2>&1 & pid=$!
wait_for_fixture "$pid" "$root/service.log" 'production TLS service ready'
NODE_EXTRA_CA_CERTS="$root/tls/root.pem" "$NODE" Tests/TLS/review.mjs "$root"
