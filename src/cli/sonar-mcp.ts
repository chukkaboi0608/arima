#!/usr/bin/env node
import { openCurrentSonarLeaseDirectory, runSonarProxyStdio, sonarProxyBearerBinding } from '../local/hosted-sonar-stdio.js';

// Only this entry point consumes the named Tirion MCP binding. Do not retain it
// in the JS environment or pass it to another process.
const bearer = process.env[sonarProxyBearerBinding];
delete process.env[sonarProxyBearerBinding];
const root = process.env.TIRION_HOME;
let leaseDirectory: ReturnType<typeof openCurrentSonarLeaseDirectory> | undefined;
try {
  if (process.argv.length === 2 && root && process.env.HOME === root && bearer) {
    leaseDirectory = openCurrentSonarLeaseDirectory(root);
  }
}
catch { /* Invalid or unsafe lease directories fail closed without path details. */ }
if (process.argv.length !== 2 || !root || process.env.HOME !== root || !bearer || !leaseDirectory) {
  process.exitCode = 1;
} else {
  process.umask(0o077);
  try {
    await runSonarProxyStdio(root, bearer, process.stdin, line => new Promise<void>((resolve, reject) => {
      process.stdout.write(line, error => { if (error) reject(error); else resolve(); });
    }), undefined, leaseDirectory.lease);
  } catch {
    // Do not write parser, transport, binding or credential details to stderr.
    process.exitCode = 1;
  } finally { leaseDirectory.close(); }
}
