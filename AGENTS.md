# AGENTS.md

User-facing docs (`README.md`, `README.zh-CN.md`) are written for a Pi user evaluating permission settings — not for this fork's author.

- Say what the behavior is in plain language; write at the reader's level, not your own.
- Every doc claim must trace to `src/` behavior. Audit claims against the code before merging; fix whichever of the claim or the code is wrong.
- `README.md` (English) and `README.zh-CN.md` change together and stay semantically identical.
- Do a fresh-eyes copy pass with the reader persona in mind before merging.
- `bun test` and `bun run typecheck` pass before any PR.
