#!/usr/bin/env node
import { readFileSync } from 'node:fs';

const args = process.argv.slice(2);
// Require a complete SemVer string, with no trailing whitespace or newline.
const semver = /^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(?:-(?:0|[1-9][0-9]*|[0-9]*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9][0-9]*|[0-9]*[A-Za-z-][0-9A-Za-z-]*))*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?![\s\S])/;

if (args.length === 0 || (args.length === 1 && args[0] === '--help')) {
  console.log('Usage: arima [--help | --version]');
} else if (args.length === 1 && args[0] === '--version') {
  try {
    const manifest = new URL('../../../package.json', import.meta.url);
    const data: unknown = JSON.parse(readFileSync(manifest, 'utf8'));
    if (
      typeof data !== 'object' || data === null || !('version' in data) ||
      typeof data.version !== 'string' || !semver.test(data.version)
    ) {
      throw new Error('Invalid package version');
    }
    console.log(data.version);
  } catch {
    console.error('Unable to determine package version.');
    process.exitCode = 1;
  }
} else {
  console.error('Invalid arguments. See arima --help.');
  process.exitCode = 1;
}
