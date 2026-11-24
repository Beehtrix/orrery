---
name: apply-review-fixes-and-tests
description: Apply code review findings to the current branch, update or add tests, run the suite, and commit locally. Use after a reviewer requested changes.
---

# Apply review fixes and tests

1. Read the findings (JSON provided in the prompt). Order: blockers, majors, minors, nits.
2. For each finding: locate the code, fix the root cause, then add or update a test proving the fix. If you disagree with a finding, do not silently skip it: state why in your final summary.
3. Run the full relevant build and tests; everything must pass. Never ignore, skip, or delete a test to get green; fix the cause.
4. Re-read your diff for regressions and unrelated edits.
5. Commit locally: `<ref> Address review: <short summary>`, where `<ref>` is the work item reference given in the prompt. Do not push.
6. Reply with a table: finding, action taken, test added.

If a finding is ambiguous or conflicts with the acceptance criteria, use the `ask-human-when-blocked` skill.
