# Security policy

## Reporting a vulnerability

Please do not open a public issue for a security problem.

Report it privately with GitHub's **Report a vulnerability** button on the repository's Security tab (private vulnerability reporting). Include what you found, the steps to reproduce it and the version or commit you tested.

You can expect an answer within a few days. Once a fix is released, the report can be made public with your name if you wish.

## Scope

The app holds sign-ins and secrets for the services it connects to, and is meant to run on your own machine: its port is bound to `127.0.0.1` only. Reports about exposing it on a network are out of scope; reports about how it stores secrets, how agents are sandboxed or how approvals can be bypassed are very welcome.

Never put real secrets, tokens or webhook URLs in an issue, a pull request or a test.
