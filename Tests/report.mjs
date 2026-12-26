import { execFileSync } from 'node:child_process';
import { homedir } from 'node:os';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

// Keep enough context to reproduce a review without publishing a machine name or checkout.
export function reportInfo(suite) {
  let revision = null;
  try {
    revision = execFileSync('git', ['rev-parse', '--short=12', 'HEAD'], {
      encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 2000,
    }).trim();
  } catch { /* An exported source tree need not include .git. */ }
  return { suite, revision, platform: process.platform, arch: process.arch, node: process.version };
}

// Error messages and nested diagnostics can contain absolute file names, too.
export function reviewJSON(report, outputDirectory) {
  const paths = [[resolve(outputDirectory), '<output>'], [process.cwd(), '<repo>'], [homedir(), '<home>']]
    .filter(([dir]) => dir.length > 1)
    .flatMap(([dir, label]) => [...new Set([dir, encodeURI(dir), pathToFileURL(dir).pathname])]
      .map(value => [value, label]))
    .sort(([a], [b]) => b.length - a.length);
  return JSON.stringify(report, (_, value) => {
    if (typeof value !== 'string') return value;
    for (const [dir, label] of paths) {
      value = value.replaceAll(dir, label);
    }
    return value;
  }, 2);
}
