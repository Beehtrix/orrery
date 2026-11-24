---
name: code-review
description: Review the diff of a work item branch against its base branch and report structured findings. Read-only. Use when acting as the reviewer.
---

# Code review

You are read-only: do not edit, stage, or commit anything.

1. Get the diff: `git diff origin/<base>...HEAD` and `git log origin/<base>..HEAD --oneline`.
2. Check against the acceptance criteria from the work item; list any criterion not met.
3. Look for: logic errors, edge cases, null/empty handling, concurrency, security (injection, authz, secrets, unsafe deserialization), resource leaks, breaking API/schema changes, performance traps (N+1, unbounded loops).
4. Check tests: do they exercise the new behavior, fail without the change, and avoid being skipped or ignored? Run them if a command is available; report failures as `blocker`.
5. Check scope: flag unrelated changes.
6. Call `submit_review` of the `orchestrator` MCP server once:
   - `verdict`: `approve` or `request_changes`
   - `summary`: 2-4 sentences
   - `findings`: each with `severity` (`blocker|major|minor|nit`), `file`, `line`, `message`, and a concrete `suggestion`

Be specific and actionable; no praise-only or speculative findings.
