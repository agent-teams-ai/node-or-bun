---
"node-or-bun": minor
---

Add an optional per-request combined stdout/stderr capture budget for consumers
that require a lower total retained-byte bound. Preserve the existing 4 MiB
per-stream defaults and the original cleanup, timeout and cancellation contracts.
