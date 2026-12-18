# M1 hosted Sonar proxy and launcher status

## Role bootstrap contract

- Use a dedicated Linux role account and an explicitly supplied, canonical,
  role-owned directory at mode `0700`. No symlink components. This directory
  is the only `TIRION_HOME`; the proxy also requires `HOME` to be that directory.
- The sole `sonarqube_ci` MCP registration is a stdio child running the built
  `src/cli/sonar-mcp.ts` entry point with no application arguments. The role
  operator provisions its protected binding with Tirion's `mcp secret set`
  command, scoped to that registration, using `--env ARIMA_SONAR_MCP_BEARER`.
  Supply the secret via the CLI's protected input mechanism. Never put it in
  configuration, shell history, command arguments, or the parent environment.
  ARIMA neither sets nor reads Tirion's protected credential store.
- `withSonarInvocationGrant` exclusively creates `.m1-sonar-active/` in that
  role root, outside any workspace. Its `0600` `grant.json` contains only
  `operation`, `projectKey`, and `deadlineMs`. The proxy reads it with no-follow
  and owner/mode checks. It atomically links an invocation-owned inode before
  the first upstream tool call, so a restarted child under the same lease
  cannot retry a lost reply. The supervisor must be quiescent before grant
  cleanup. Never take over an extant lock automatically.
- The proxy sends the bearer only to `https://api.sonarqube.us/mcp` and accepts
  no endpoint override. It uses bounded streamable HTTP, rejects redirects and
  mismatched response identities, and exposes only the exact assigned tool.
  There is no REST or synthetic production fallback.

## Implemented deterministic contract

The launcher inspects the named MCP registration and exact role permission
decisions through the pinned Tirion CLI, verifies the isolated Ask config set,
and rejects any mismatch. It invokes Omega with a minimal explicit environment,
required sandbox and fail-on-ask settings, exact tool allowlisting, private
captures and bounded runtime. Gemini structured output uses the existing
two-stage resume plan; the second stage denies all tools and resumes the same
session. Captures must be paired, complete and consistent with provider pins,
usage bounds and the existing receipt validators.

The coordinator binds provider identity to the immutable mission baseline and
dispatches only after the durable baseline checkpoint is valid. Fixtures cover
the launcher, coordinator, exact MCP grants, proxy forwarding and failure
handling. These deterministic checks do not establish live Google, hosted Sonar
MCP, GitHub or scanner acceptance; those remain required for M1.

The coordinator runs fresh baseline with immutable `effective-inference-v1`
pins, checks the durable production checkpoint before reaching the launcher
gate, and limits `PREFLIGHT` recovery to reconciliation under the broker lease.
It rejects legacy and changed effective pins. The established worker route
planning, tool-free Gemini resume, and receipt validators are unchanged.

Run the production coordinator with `arima run-m1` and explicit absolute paths
for the approved configuration, private ledger, baseline workspace, role root,
Omega binary and Tirion binary. Supply the approved mission ID, a unique
attempt ID, one of the two read operations, and `ask` or `build` mode. The
command prints only mission state and the validated receipt digest.
