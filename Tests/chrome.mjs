import { accessSync, constants, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';

// A supplied override is authoritative: never silently run a different browser.
export function chromeExecutable() {
  const override = process.env.CHROME_BIN;
  const candidates = override ? [override] : ['/Applications', join(homedir(), 'Applications')]
    .flatMap(dir => ['Google Chrome', 'Chromium'].map(app => join(dir, app + '.app/Contents/MacOS', app)));
  for (const file of candidates) {
    if (!isAbsolute(file)) continue;
    try {
      accessSync(file, constants.X_OK);
      if (statSync(file).isFile()) return file;
    } catch { /* Missing or not executable. */ }
  }
  throw new Error('Chrome unavailable. Set CHROME_BIN to an absolute, executable Chrome or Chromium path.');
}

// Only for our detached, private-profile children. Never signal an exited PID.
export async function stopChrome(child) {
  const running = () => child?.pid > 1 && child.exitCode === null && child.signalCode === null;
  if (!running()) return;
  const signal = name => {
    try { process.kill(-child.pid, name); }
    catch (error) { if (error.code !== 'ESRCH') throw error; }
  };
  const exited = new Promise(resolve => child.once('exit', resolve));
  signal('SIGTERM');
  let timer;
  await Promise.race([exited, new Promise(resolve => { timer = setTimeout(resolve, 1500); })]);
  clearTimeout(timer);
  if (running()) {
    signal('SIGKILL');
    await exited;
  }
}
