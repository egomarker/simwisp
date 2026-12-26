import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { chromeExecutable } from './chrome.mjs';
import { reportInfo, reviewJSON } from './report.mjs';

test('review metadata and nested errors omit local paths, including file URLs', () => {
  const output = join(process.cwd(), 'output #1');
  const report = {
    ...reportInfo('fixture'), checks: [{ passed: false, error: pathToFileURL(output + '/file').href }],
    detail: [output, encodeURI(output), process.cwd(), homedir()], screenshots: ['image.png'],
  };
  const result = JSON.parse(reviewJSON(report, output));
  assert.equal(result.suite, 'fixture');
  assert.ok(!('canonical' in result || 'host' in result));
  assert.deepEqual(result.detail, ['<output>', '<output>', '<repo>', '<home>']);
  assert.deepEqual(result.checks, [{ passed: false, error: 'file://<output>/file' }]);
  assert.deepEqual(result.screenshots, ['image.png']);
});

test('an invalid browser override cannot silently select an installed browser', t => {
  const previous = process.env.CHROME_BIN;
  const root = mkdtempSync(join(tmpdir(), 'browser test '));
  t.after(() => {
    if (previous === undefined) delete process.env.CHROME_BIN;
    else process.env.CHROME_BIN = previous;
    rmSync(root, { recursive: true, force: true });
  });
  for (const invalid of ['relative', root, join(root, 'missing')]) {
    process.env.CHROME_BIN = invalid;
    assert.throws(chromeExecutable, /CHROME_BIN/);
  }
  const binary = join(root, 'Browser name');
  process.env.CHROME_BIN = binary;
  writeFileSync(binary, '', { mode: 0o600 });
  assert.throws(chromeExecutable, /CHROME_BIN/);
  chmodSync(binary, 0o700);
  assert.equal(chromeExecutable(), binary);
});

test('reviewers require an unambiguous, non-privileged fixture port', () => {
  const module = new URL('./ports.mjs', import.meta.url);
  const load = port => spawnSync(process.execPath, ['--input-type=module', '-e',
    'import {serviceBase} from ' + JSON.stringify(module.href) + '; console.log(serviceBase)'],
    { env: { SIMWISP_TEST_PORT: port }, encoding: 'utf8' });
  for (const port of [undefined, '0', '1023', '65536', '01234', '1e4', '1234/path']) {
    const child = load(port);
    assert.equal(child.status, 1);
    assert.match(child.stderr, /Missing or invalid SIMWISP_TEST_PORT/);
  }
  assert.equal(load('65535').stdout.trim(), 'https://127.0.0.1:65535');
});
