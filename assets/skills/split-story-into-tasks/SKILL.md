---
name: split-story-into-tasks
description: Propose the minimal set of child tasks for a user story (usually one Implementation task with hours), refine it with the human, then create the tasks with estimates under the story in the tracker. Use when asked to subtask a story.
---

# Split a story into tasks

Typical process:

- In teams whose process creates them, every story already gets process tasks automatically, such as `Tasking`, `Non-Functional Requirements`, `Technical test` (or `FA/Technical test`), `Deploy to stg`, `FA Test`, `Deploy to prd`, `Done`. Never create these or anything that duplicates them (testing, deployments, docs, NFR, release, "done" checklists).
- On top of those, a story normally has ONE implementation task ("fix it", "create an endpoint", "Investigate, plan and document"), sometimes 2 or 3 when the deliverables are clearly separate (a new project and its rollout, or one task per environment).
- Hours are rough. Nobody needs precision; they only feed the burndown chart.

Steps:

1. Read the story, its acceptance criteria and its existing children with the `tracker` MCP server; never duplicate them. If a non-process child already covers the implementation, create nothing and say so.
2. Skim the relevant code (read-only) only as much as needed to size the work.
3. Propose the smallest split that works:
   - Default: exactly one task titled `Implementation` (or a short verb-first title when clearer) covering the whole story.
   - Use 2 or 3 tasks only when the deliverables are clearly separate (different repos or owners, or work that can run in parallel). Never more than 3. Never one task per acceptance criterion.
   - Each task gets a one to three line description and an hours estimate.
4. Estimate hours: about 2 hours per story point when the story has points (3 SP is about 8h, 5 SP about 12h, 8 SP about 20h), adjusted by what you saw in the code; without points, size it from the code. Hours cover the implementation only, since the process tasks carry their own. Round to 0.5.
5. Call `ask_human` of the `orchestrator` MCP server with the proposal (titles, hours, one-line reasoning) and at most one open question, then end your turn. Repeat only if the human asks for changes. Do not create anything before the human explicitly approves.
6. Create the approved tasks as children of the story with the `tracker` MCP server (in one call when it supports batch creation). Copy the story's sprint/iteration, area, project or team when the tracker does not inherit them, otherwise the tasks disappear from the sprint board.
7. Right after creating, set the original and remaining estimate to the agreed hours when the tracker supports them (Azure DevOps fields OriginalEstimate/RemainingWork, Jira time tracking); otherwise put the hours in the task description.
8. Verify by listing the story's children, then call `report_status` of the `orchestrator` MCP server once, with the references, titles and hours of the created tasks.

Unattended mode (sprint pre-tasking, when the prompt says there is no human): skip step 5 and never call `ask_human`. Apply steps 3 and 4 as written (one `Implementation` task by default, 2 or 3 only for clearly separate deliverables) and create the tasks right away, with hours from the story points (or 4h in total without points). The hours must be on every task before you finish, because they feed the burndown chart.
