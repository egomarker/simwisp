# Sourced by the isolated macOS test runners. Production's Swift service takes
# a port but doesn't expose its bound port. Ask the OS for one just before launch.
# The handoff isn't a reservation: only the child's own ready message permits use.
choose_service_port() {
  SIMWISP_TEST_PORT=$("$NODE" -e '
    const server = require("node:net").createServer();
    server.listen(0, "127.0.0.1", () => {
      const port = server.address().port;
      server.close(() => console.log(port));
    });')
  export SIMWISP_TEST_PORT
}

wait_for_fixture() {
  local child=$1 log=$2 marker=$3 i
  for ((i=0; i<200; i++)); do
    kill -0 "$child" 2>/dev/null || break
    if [[ -f "$log" ]] && grep -Fq "$marker" "$log"; then return 0; fi
    sleep .05
  done
  echo "Fixture exited early or timed out waiting for: $marker" >&2
  if [[ -f "$log" ]]; then cat "$log" >&2; fi
  return 1
}
