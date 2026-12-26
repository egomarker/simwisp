#!/bin/bash
set -euo pipefail
[[ "$(uname -s)" == Darwin ]] || { echo 'Device-control tests run on macOS only.' >&2; exit 1; }
: "${NODE:=node}"
source Tests/fixture.sh
root=$(mktemp -d "${TMPDIR:-/tmp}/simwisp-device-service-tests.XXXXXX")
pid=''
rawpid=''
ready_port=''
cleanup() {
 if [[ -n "$pid" ]] && kill -0 "$pid" 2>/dev/null; then
  if [[ -n "$ready_port" ]]; then
   curl --noproxy '*' --max-time 3 --silent --cacert "$root/tls/root.pem" -X POST "https://127.0.0.1:$ready_port/fixture/release-all" >/dev/null || true
  fi
  kill -TERM "$pid"; wait "$pid" || true
 fi
 if [[ -n "$rawpid" ]] && kill -0 "$rawpid" 2>/dev/null; then kill -TERM "$rawpid"; wait "$rawpid" || true; fi
 if [[ -n "${TEST_OUTPUT:-}" ]]; then mkdir -p "$TEST_OUTPUT"; cp "$root"/*.png "$root"/device-service-review.json "$root"/service.log "$TEST_OUTPUT"/ 2>/dev/null || true; fi
 rm -rf "$root"
}
trap cleanup EXIT
sources=()
for file in Sources/*.swift; do [[ "$file" == Sources/SimwispApp.swift ]] || sources+=("$file"); done
xcrun swiftc -swift-version 5 -O Tests/FixturePort.swift "${sources[@]}" Tests/DeviceControl/Service/main.swift -o "$root/service"
cp -R Resources/Web "$root/Web"
if [[ "${HEADLESS_REVIEW:-}" == 1 ]]; then
 "$NODE" Tests/Android/raw-peer.mjs "$root" > "$root/raw-peer.log" 2>&1 & rawpid=$!
 for ((i=0;i<100;i++)); do [[ -f "$root/raw-peer.json" ]] && break; sleep .05; done
 [[ -f "$root/raw-peer.json" ]] || { cat "$root/raw-peer.log" >&2; exit 1; }
fi
choose_service_port
"$root/service" "$root" > "$root/service.log" 2>&1 & pid=$!
wait_for_fixture "$pid" "$root/service.log" 'Isolated device-control service ready'
ready_port=$SIMWISP_TEST_PORT
NODE_EXTRA_CA_CERTS="$root/tls/root.pem" "$NODE" Tests/DeviceControl/review.mjs "$root"
