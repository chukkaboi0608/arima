# SD-001: seeded-defect pipeline benchmark (not an upstream finding)

`results.json` records a single offline run of `scripts/benchmark-seeded-defect.mjs`, which was executed in local Docker.

The harness does the following:

1. Plants one known defect in a pinned PyTransitions tree. In `Event._process`, a passing internal transition no longer stops the search for a matching rule.
2. Computes the seeded tree digest and the seed digest.
3. Loads property authority, but only from an operator approval bound to that exact seeded target.
4. Runs the production exploration of the approved properties against the seeded image.
5. Sends the first verified finding through the behavioural repair Judge.

The upstream suite does not detect the planted defect: on the seeded image, pytest gives the same counts as on the pinned tree.

Caveats:

- The defect was planted deliberately and is already known. It is not a discovery in upstream PyTransitions.
- Blue was a deterministic fixture that reverses the planted seed. It does not show Tirion authoring a repair on its own.
- The candidate passed the local checks only. It is held at the remote gate and was not remotely verified.
- This run used the Judge as of commit `bc5b36e`, which is before the verification hardening that followed it.
