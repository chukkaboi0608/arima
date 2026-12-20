# Evidence and benchmarks

[README](../README.md) · [Operations](OPERATIONS.md)

## Public benchmark: SD-001

See the [benchmark description](../benchmarks/sd-001/README.md), [recorded results](../benchmarks/sd-001/results.json) and [harness](../scripts/benchmark-seeded-defect.mjs).

The benchmark deliberately plants a known behavioral defect in a pinned PyTransitions tree. The upstream test counts remain unchanged. Approved properties are explored against the seeded image and a finding is passed through the behavioral Judge.

This is an offline Docker benchmark, not a newly discovered upstream bug. Blue reverses the seed deterministically; it is not an autonomous Tirion-authored repair. Local checks pass but the remote gate is not verified. The retained public result predates subsequent Judge hardening.

## How to read evidence

| Category | What it establishes |
| --- | --- |
| Unit and simulated integration tests | Implementation behavior under controlled conditions |
| Seeded benchmark | Detection and verification against a deliberately planted defect |
| Real target experiment | Observed behavior of the exact pinned target |
| Live autonomous repair | Requires actual model-generated candidate and independent verification |
| Qualifying unattended mission | Requires measured uninterrupted unattended useful work, not just elapsed time |

Do not aggregate repeated experiments into unique defects or count ambiguous observations as confirmed failures. A missing measurement is unknown, not zero.

## Verification

Review the exact target identity, approved contract, baseline, repeated observations, candidate identity, independent challenge, regression results and exact-head quality gate where applicable. Use the report verification command in [Operations](OPERATIONS.md#morning-verdict--investigator-edition).

No complete live autonomous repair or qualifying overnight result is asserted by this document. Additional sanitized evidence should be added only after it exists and is verified.
