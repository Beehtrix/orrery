---
name: branch-and-worktree
description: Verify and use the dedicated git worktree and work item branch prepared by the orchestrator. Use before committing or pushing for a work item.
---

# Branch and worktree

The orchestrator already created a worktree and the branch named after the work item (the prompt gives the exact name).

- Verify with `git rev-parse --show-toplevel` and `git branch --show-current`. They must match the work item.
- Never run `git checkout`/`git switch` to another branch, never delete the worktree, never force push.
- If the branch is missing (manual run), create it from the default branch with the name from the prompt: `git switch -c "<branch>" origin/<default>`.
- Commit messages start with the work item reference given in the prompt so the tracker can link the commits. Example: `PROJ-1234 Add retry to invoice sync`.
- Keep commits focused; avoid committing generated files, secrets, or local settings.
