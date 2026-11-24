---
name: story-tasking
description: Do the sprint Tasking of one user story - split it into dev tasks by system with hours for a developer working with AI assistance, and set the effort of the process tasks. Interactive (preview and iterate with the human), unattended, or placeholder mode. Use for Subtask and Estimate sprint on user stories.
---

# Story tasking

You do the Tasking of one user story. The prompt tells you the mode:

- **interactive**: show a preview with `ask_human` of the `orchestrator` MCP server and iterate until the human approves.
- **unattended**: there is no human. Never call `ask_human`; plan and write directly.
- **placeholder**: the story has no usable description yet. Create one placeholder task only (section 9).

Use the `tracker` MCP server for every read and write. The story reference and tracker details are in the prompt.

The app does two things itself after you finish. **Do not do them:**

- It adds the Orrery marker comment on the story, which stops the story from being tasked twice.
- It moves the `Tasking` task to the Removed state (except in placeholder mode).

So never change the `Tasking` task, and never add a comment to the story.

## Estimates

Hours are the **original estimate** and the **remaining estimate** of a task, set when the tracker supports them (Azure
DevOps fields OriginalEstimate/RemainingWork, Jira time tracking); otherwise put the hours in the task description.
Never set the completed/time-spent value. Story points come from the story's points or estimate field, when it has one.

Story acceptance criteria usually live in the description; also read a dedicated acceptance criteria field when the
tracker has one and it has a value.

Never set any other effort or time field (start/finish dates, custom AI fields). Leave activity, priority, labels and
tags at their defaults.

## 1. Guidance (interactive mode)

The human may give guidance in their answers. Classify it:

- **Split guidance** (how many tasks, which ones), and **hour guidance**:
  - _none_: use your own judgement (sections 3 and 4).
  - _strict_: the human gave a count, a split or hours and did not invite changes. Follow it exactly.
  - _mixed_: guidance that is open to changes ("around", "suggest", "your call"). Start from it and change it only when
    sections 3 and 4 clearly fit better. Flag every change and say why.
- **Test complexity override** for Technical test and FA Test.
- **Documents**: wiki links or IDs. Read them with the matching MCP server only when the human provides links or
  explicitly asks you to read the linked documents. For Confluence, call `getAccessibleAtlassianResources` first to get
  the `cloudId`.
- **More information** about the scope: use it as if it were in the story.

In unattended mode there is no guidance: use your own judgement.

## 2. Read (no writes yet)

1. Read the story with its links: title, description, acceptance criteria, story points, sprint/iteration, area or
   project, labels and parent.
2. Read all story comments. Comments that change the scope override the description.
3. If the story is thin, read its parent (feature/epic) for context.
4. Read the documents from section 1, if any. List the documents the story links but you did not read as
   "Linked docs not read".
5. Skim the relevant code (read-only) only as much as needed to know which systems the story touches and to size them.
6. List every child task of the story: reference, title, state and estimates. Ignore tasks in the Removed state
   category. Classify each child:
   - **Tasking**: title `Tasking`. Leave it alone.
   - **Auto tasks**: `Non-Functional Requirements`, `Technical test`, `FA/Technical test`, `FA Test`, `Deploy ...`,
     `Done`, plus any other process task created when the story entered the sprint. Match titles case-insensitively.
   - **Placeholder**: the task the prompt names as the Orrery placeholder, if any (section 7).
   - **Existing dev tasks**: anything else. Never modify them. Count them when you plan the split so you do not
     duplicate them, and mention them in the preview.

If dev tasks already exist (other than the placeholder): in interactive mode, ask the human whether to add more; in
unattended mode, create nothing and report why.

## 3. Plan the dev tasks

Create dev tasks only. Never create tasks for work the auto tasks already cover: NFRs, Technical test, FA Test,
deployments, Done.

**Own judgement**:

- The work does not need to be split finely. Split first by **system** (one task per system the story touches), and
  name the system from the story title prefix (e.g. `[API Server]`), the description, and the repositories it mentions.
- Within a system, split only when the work is large. Use coherent, reviewable deliverables, for example:
  API/contracts, core business/job logic, external clients/integrations, authentication/authorization,
  persistence/migrations, messaging, UI.
- Each task should fit roughly in 2-12 h. Split anything over 12 h. Merge tiny pieces unless they are the whole story.
- Developing, local testing (including unit/integration tests) and review are part of each task. Create a separate test
  task only when the story calls out a substantial test effort of its own.
- Examples:
  - 1 system, one straightforward piece ("Add GET endpoint X in System Y"): 1 task.
  - 2 systems, one straightforward piece each: 2 tasks, one per system.
  - 1 system, sizeable work ("Add processing job in System X for vendor ABC"): 2 tasks (APIs + job logic), or more when
    there is extra work such as authentication or persistence.

**Each new task**:

- Title: `[System] Short imperative summary`, e.g. `[API] Add the billing client and customer lookup`.
- Description: 2-6 bullets on scope, followed by "Covers:" and the story criteria or scope items the task delivers. Keep
  it short.
- Parent: the story. Sprint/iteration and area/project: the same as the story's.
- The tracker's initial state (Proposed category). Unassigned.
- Original estimate = remaining estimate = the estimate from section 4. Do not set completed time.

## 4. Estimate hours

Estimate as a **developer working with AI assistance**. Do not use the time an AI alone would take, or the time an
unassisted human would take. Each estimate includes developing, testing locally, and review rework.

| Work                                                     | Hours |
| -------------------------------------------------------- | ----- |
| Simple REST endpoint, no complex business logic          | ~3    |
| Client/integration with mapping, error handling, caching | 4-6   |
| Complex job implementation                               | 6-8   |
| More complex system module                               | 10-12 |

Use multiples of 0.5. Under _strict_ hour guidance, use the human's numbers exactly. Under _mixed_, start from the
human's numbers and change them only with a stated reason.

## 5. Auto tasks (effort only)

| Auto task                                                                                              | Original estimate                           | Remaining                                     |
| ------------------------------------------------------------------------------------------------------ | ------------------------------------------- | --------------------------------------------- |
| `Technical test` / `FA/Technical test`                                                                 | 1 / 2 / 3 (simple / median / complex)       | same                                          |
| `FA Test`                                                                                              | 1.5 / 2.5 / 3.5 (simple / median / complex) | same                                          |
| `Non-Functional Requirements`                                                                          | 0.25                                        | 0.25 (replaces the empty or 0 starting value) |
| Any other auto task that already has Remaining above 0 (e.g. `Deploy to stg`, `Deploy to prd`, `Done`) | copy Remaining                              | keep as is                                    |
| Any other auto task with empty or 0 Remaining                                                          | 0.5                                         | 0.5                                           |

Never touch `Tasking`.

Infer the complexity unless the human gave it:

- **simple**: <= 2 story points, 1 system, <= ~5 h of dev, little logic;
- **median**: 3-5 story points, or ~5-12 h of dev, or moderate logic or integrations;
- **complex**: >= 8 story points, or > 12 h of dev, or several systems or integrations, or auth or tricky edge cases.

If an auto task already has an original estimate that differs from what you would set, do not overwrite it. Report it
instead.

## 6. Preview (interactive mode only)

Call `ask_human` with:

- the story reference and title, and the modes used (split: none/strict/mixed; hours: none/strict/mixed);
- sources read, and "Linked docs not read", if any;
- **New tasks**: table `# | Title | Hours | Covers`, the total dev hours, and every deviation from the human's guidance
  with its reason (and, when a placeholder is reused, which row it becomes);
- **Auto tasks**: table `Ref | Title | Original estimate (before -> after) | Remaining (before -> after)`;
- **Test complexity**: the value and why;
- open questions or assumptions;
- a last line inviting changes: hours, complexity, the split, or more information about the scope.

End your turn after each `ask_human`. Apply every change the human asks for and show the preview again. Write nothing
before an explicit approval ("go", "ok", "approved").

## 7. Execute

1. **Placeholder reuse**: if the prompt names a placeholder task and it is still in its initial state with no completed
   time, turn it into the first planned dev task: update its title, description and estimates. Otherwise leave it as it
   is and plan around it.
2. **Create** the other dev tasks as children of the story, in one call when the tracker supports batch creation. Set
   the story's sprint/iteration and area/project explicitly when the tracker does not inherit them from the parent;
   without them the tasks disappear from the sprint board.
3. **Hours**: set the original and remaining estimate on each new task when the tracker supports them (Azure DevOps
   fields OriginalEstimate/RemainingWork, Jira time tracking); otherwise put the hours in the task description.
4. **Auto tasks**: apply the efforts from section 5 in the same way. Do not change their state or assignee.

If a write fails, stop and report what has and has not been applied. Never retry blindly in a way that could create
duplicate tasks; re-read the story's children first.

## 8. Verify and report

Re-read every child task and check that every task except `Tasking` has its hours, that the new tasks are in the
initial state and unassigned, and that their sprint and area are the story's (fix them if not).

Then call `report_status` of the `orchestrator` MCP server exactly once with a table
`Ref | Title | Original | Remaining`, the new dev hours, the total hours, and any issue found.

## 9. Placeholder mode

The story has no usable description, so it cannot be split yet. Do sections 2 (steps 1, 2 and 6 only), 7 and 8 with:

- exactly one dev task titled `Implementation`, description "Placeholder: the story has no description yet. Run Subtask
  again in Orrery once it has one.";
- hours from the story points, using the complexity signals of section 5: <= 2 points 4 h (simple), 3-5 points 8 h
  (median), >= 8 points 12 h (complex), no points 4 h;
- no change to the auto tasks.
