# Configuration and authorization

[Quick start](QUICKSTART.md) · [Operations](OPERATIONS.md)

The full mission configuration is a strict JSON object, defined in [mission.ts](../src/contracts/mission.ts). Unknown or duplicate keys are rejected. Investigation profiles use a separate reviewed-contract workflow.

| Required field | Meaning |
| --- | --- |
| schemaVersion | 1 |
| repository, baselineSha | Exact supported repository and pinned commit |
| targetRoot | Absolute local checkout path |
| publicContractPaths | Nonempty relative paths exposed as public contracts |
| allowedPaths | Nonempty relative paths defining authorized scope |
| testProfile | pytest |
| deadlineUtc | Future UTC timestamp, at most seven hours ahead |
| requestLimit | Integer 1–10000 |
| concurrency | Integer 1–2 |
| paidInr | 0 |
| publish | false |
| sonarRegion | US |
| sonarProjectKey, sonarOrganization | Approved scanner identity |

Optional fields: dataClassification (private by default; public or synthetic are also accepted), inference (providerProfile, baseModel, requestsPerMinute, tokensPerMinute, requestsPerDay), and verifiedBaseScan (only for the supported scanner baseline). See [baseline pins](../src/contracts/baseline-pins.ts) for exact supported identities.

## Approval

The approval is a separate JSON file with exactly schemaVersion: 1, configSha256 (SHA-256 of the exact configuration bytes), baselineSha and authorized: true. It must be reviewed by the operator, outside the target checkout, in an operator-owned directory with mode 0700. The file must be owned by the operator, mode 0600, and have one hard link. Preflight requires Linux and canonical absolute paths.

Inspect the configuration before authorizing it. Use sha256sum on the exact file to obtain the digest; do not change its bytes after approval. Never manufacture a replacement approval to bypass a rejection or resume an existing mission with changed scope.

## Authentication

Keep credentials separate from configuration and target source. The dedicated Tirion role root is mode 0700 and is the role's TIRION_HOME. The Sonar role registers only the built stdio proxy for sonarqube_ci. Provision ARIMA_SONAR_MCP_BEARER through Tirion's protected MCP secret mechanism, not shell arguments or environment dumps. See the exact [role bootstrap contract](../src/local/production-tirion.md).

Model credentials belong in the separate model authentication root. Verify provider identity, effective retry policy and usage limits before dispatch. See [request accounting](../src/local/tirion-request-budget.md). Do not assume free quota availability or substitute providers silently.

## Target preparation

The standalone investigation profile registry is [here](../src/targets/investigation-profiles.ts). It currently defines python-semver, with exact source and archive digests, materialized symlinks, import roots and pytest options. PyTransitions is supported by the separate baseline/property mission path. These are not interchangeable arbitrary-repository adapters.

The operator must stage the verified source, dependencies and image and review the contracts. No public turnkey provisioning bundle is supplied by this guide.
