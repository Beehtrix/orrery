---
name: ask-human-when-blocked
description: Ask the human developer a question through the orchestrator when blocked or when a requirement is ambiguous. Use instead of guessing on product or architecture decisions.
---

# Ask the human when blocked

Ask only when you cannot proceed safely: contradictory or missing acceptance criteria, a product decision, missing credentials/access, or a risky destructive action. Do not ask about things you can discover in the repo.

1. Make the question self-contained: context in one line, the decision needed, 2-3 options, and your recommendation.
2. Call `ask_human` of the `orchestrator` MCP server with that text.
3. Immediately end your turn. Do not continue working and do not call other tools. The answer arrives as the next user message; resume from there.
4. Record the decision in the commit message or PR description when it shaped the implementation.
