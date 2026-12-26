// Keep raw Host/Origin checks and ordinary requests on the same isolated listener.
export function fixturePort(key = 'SIMWISP_TEST_PORT') {
  const value = process.env[key];
  const port = Number(value);
  if (!Number.isInteger(port) || port <= 1023 || port > 65535 || String(port) !== value) {
    throw new Error('Missing or invalid ' + key + '; use the fixture runner.');
  }
  return port;
}

export const servicePort = fixturePort();
export const serviceBase = 'https://127.0.0.1:' + servicePort;
