---
name: implement-feature
description: Plan, implement, test, and commit a work item in the current worktree. Use after intake when writing code for a story, bug, or task.
---

# Implement a feature

1. Explore the repo: README, build/test commands (look at CI pipeline files, `package.json`, `*.sln`, `Makefile`), and neighboring code that does something similar.
2. Write a short plan (files to touch, tests to add). For a bug, first write a failing test that reproduces it.
3. Implement in small steps. Follow existing conventions (naming, error handling, logging, DI). Do not refactor unrelated code.
4. Add or update tests covering every acceptance criterion. Match the repo's test framework and layout.
5. Build and run the relevant tests; fix failures at the root cause. Never skip, ignore, or delete a test to make it pass.
6. Run the repo's formatter/linter if one exists.
7. Review your own diff (`git diff origin/<base>...`) for leftovers: debug code, TODOs, unrelated edits.
8. Commit locally with the work item reference given in the prompt as prefix. Do not push.

When finished, summarize: what changed, how it was tested, and any follow-up the reviewer should know about.
