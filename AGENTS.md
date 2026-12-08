# Agent instructions

**Live-update-first:** before applicable module design, implementation or review, read the [organization rule and maintained executable examples](https://github.com/agent-teams-ai/.github/blob/main/docs/engineering-quality-standard.md#live-update-first-start-here). Check the current example sources and qualification status before copying them; use LMU only for qualified target profiles and keep any temporary fallback explicit in the owning plan/ADR.

Use the [documentation map](docs/README.md) to select the relevant contract, decision, migration or evidence.

This repository owns a production-importable process mechanism. It must not
depend at runtime on Engineering Foundation, Stack Toolchain, Electron, or consumer
business policy. Stack Toolchain is permitted only as an exact development dependency
for repository checks and compilation; it must never enter production dependencies.

Before planning, implementing, or reviewing changes, read the canonical
[organization Engineering Quality Standard](https://github.com/agent-teams-ai/.github/blob/main/docs/engineering-quality-standard.md).
Apply Clean Architecture, SOLID, and DRY proportionally. Keep one lifecycle owner,
explicit Node/Bun adapter entrypoints, and runtime-neutral public contracts.
Do not add a service registry, general command DSL, supervisor, or desktop API.

For organization consumers, follow the canonical
[node-or-bun process execution rule](https://github.com/agent-teams-ai/.github/blob/main/docs/development-tools.md#node-or-bun-process-execution).
This repository is the upstream owner of the portable bounded process mechanism.
When a consumer identifies a concrete reusable gap, prefer the smallest
compatible change here over another generic consumer runner, if assigned.
Require a real consumer need, shared Node/Bun conformance and real-process
regression evidence, and installed-artifact qualification. Keep a single
lifecycle owner; PTY, interactive sessions, streaming supervision, process-tree
containment and product/Host policy remain outside the current contract.
Do not add a general compatibility layer or speculative APIs.

Implementation follows the reviewed Process Runtime and Foundation Bun migration
plan supplied in the worker's task contract. That contract also supplies the full
Q instructions and applicable owner rules. Missing contract input must be reported,
not replaced by guessed requirements.

- Write new handwritten tooling and harnesses in TypeScript and typecheck them.
- Run process fixtures only in owned disposable TEST directories.
- Preserve bounded output, honest cleanup failures, cancellation and timeout
  precedence, and explicit limitations of direct-child ownership.
- Share conformance cases between adapters; do not duplicate tests at every layer.
- Use short conventional branches and Conventional Commits.
- Use the actual contributor's configured author and committer identity and
  preserve existing contributor attribution. Follow the [central authorship policy](https://github.com/agent-teams-ai/.github/blob/main/GOVERNANCE.md#contributor-identity-and-agent-environments).
- Implementation changes require independent technical review and relevant CI
  before merge. The initial branch is a non-code admission baseline only.
- Supported releases are published by the reviewed GitHub-hosted OIDC workflow.
  Any namespace bootstrap is explicitly unsupported and separately reconciled.
- Never store credentials, local links, build outputs, or dependency directories
  in Git. Do not modify another agent's work.

The first implementation pull request must provide meaningful `check` and
adapter conformance commands, package qualification, and the corresponding CI.
Do not claim these commands exist in this baseline.
