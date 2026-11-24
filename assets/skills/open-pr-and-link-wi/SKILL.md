---
name: open-pr-and-link-wi
description: Push the work item branch, create the pull request, link it to the work item, comment, and report. Use as the final step.
---

# Open the pull request and link the work item

1. Make sure the working tree is clean and tests passed in the last run. Push without force: `git push -u origin "<branch>"`.
2. Create the pull request on the repository's host: GitHub with `gh pr create` or the GitHub MCP server, GitLab with `glab mr create`, Azure Repos with the `tracker` MCP server.
   - source: the work item branch, target: the base branch given in the prompt
   - title: `<ref> <work item title>`, where `<ref>` is the work item reference given in the prompt
   - description: summary of the change, how it was tested, review outcome, and `<ref>` on its own line
3. Link the PR to the work item with the `tracker` MCP server, unless the reference in the title and description already links it.
4. Add a comment on the work item with the PR URL and a 2-3 line summary.
5. Change the work item state only when the prompt asks for it (Orrery usually moves it to review itself, and closes it once the PR is merged). If the transition is rejected, leave the state and mention it in the comment.
6. Call `report_status` of the `orchestrator` MCP server with `pullRequestUrl` and a short summary.

Never merge, complete, or auto-complete the pull request.
