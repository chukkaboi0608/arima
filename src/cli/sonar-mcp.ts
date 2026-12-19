#!/usr/bin/env node
import { openCurrentSonarLeaseDirectory, runSonarProxyStdio, sonarProxyBearerBinding } from '../local/hosted-sonar-stdio.js';

// Only this entry point consumes the named Tirion MCP binding. Do not retain it
// in the JS environment or pass it to another process.
const bearer = process.env[sonarProxyBearerBinding];
delete process.env[sonarProxyBearerBinding];
// Tirion filters the stdio environment. The launcher verifies the registered
// working directory separately from the protected bearer binding.
const root = process.cwd();
let leaseDirectory: ReturnType<typeof openCurrentSonarLeaseDirectory> | undefined;
try {
  if (process.argv.length === 2 && bearer) {
    leaseDirectory = openCurrentSonarLeaseDirectory(root);
  }
}
catch { /* Invalid or unsafe lease directories fail closed without path details. */ }
if (process.argv.length !== 2 || !bearer || !leaseDirectory) {
  const code = !bearer ? 'binding-unavailable' : process.argv.length !== 2 ? 'unexpected-arguments' : 'lease-unavailable';
  process.stderr.write(`arima-sonar-mcp: ${code}\n`);
  process.exitCode = 1;
} else {
  process.umask(0o077);
  try {
    await runSonarProxyStdio(root, bearer, process.stdin, line => new Promise<void>((resolve, reject) => {
      process.stdout.write(line, error => { if (error) reject(error); else resolve(); });
    }), undefined, leaseDirectory.lease, code => process.stderr.write(`arima-sonar-mcp: ${code}\n`));
  } catch {
    process.stderr.write('arima-sonar-mcp: transport-stopped\n');
    process.exitCode = 1;
  } finally { leaseDirectory.close(); }
}
