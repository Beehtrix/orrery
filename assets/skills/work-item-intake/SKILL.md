---
name: work-item-intake
description: Read a work item (and its parent/children/comments) through the tracker MCP server and turn it into a clear implementation brief. Use at the start of any work item task.
---

# Work item intake

1. Read the work item with the `tracker` MCP server, using the reference given in the prompt. Include description, acceptance criteria, state, labels or area/iteration when the tracker has them, and links.
2. Read its comments and its parent when it has one; parents often carry the real goal.
3. Strip HTML from description and acceptance criteria.
4. Write a brief (in your reply, not in the repo):
   - Goal in one sentence
   - Acceptance criteria as a checklist
   - Out of scope
   - Open questions
5. If an open question blocks implementation, use the `ask-human-when-blocked` skill before coding.
