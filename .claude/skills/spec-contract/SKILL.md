---
name: spec-contract
description: Write or revise a machine-checked requirements contract (specs/<name>/requirements.yaml) in this repository — who may do what, when, and what is still undecided, where several actors race or fail. The Bellows rules on top of the dt toolkit's spec-contract skill. Use for "/spec-contract", "write a requirements contract", "decision table for X", "record my decision on U3".
---

# Requirements contracts in this repository

Read `plugins/dev-toolkit/skills/spec-contract/SKILL.md` and follow it, with `plugins/dev-toolkit` as the plugin root:
CONTRACT is `sh plugins/dev-toolkit/skills/spec-contract/contract.sh`. This checkout's copy wins over an installed
plugin, which may be older. On top of it:

- Read `docs/requirements-contracts.md` first. `specs/task-volume/requirements.yaml` is the full worked example, with a
  TLA+ model, `mutants.yaml` and a check of its own in `checks.mjs`.
- The repository is public: no ticket keys, customers, deployments, hostnames or task ids in a contract.
- Step 4: the CI check is a test. Add the contract to `core/test/spec-requirements.test.ts`: valid, plus the one or two
  properties that matter most. Name the cited files in it, so a change to one selects the suite.
- Step 7: follow-ups go to Linear, `linear issue create --team BEL`. Add the contract to the table in
  `docs/requirements-contracts.md`, and run `npm run lint:changed`, `npm run typecheck` and the `core/test/spec-*` suites.
