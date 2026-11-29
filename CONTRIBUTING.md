# Contributing

Thanks for taking an interest. Pull requests come from forks: nobody but the maintainer pushes to this repository directly, and `main` only changes through a pull request.

## Before you start

- For anything bigger than a small fix, open an issue first so the approach can be agreed.
- Integrations with an outside service follow that service's official documentation, and the pull request links the pages it was written from.
- Never commit secrets, tokens, webhook URLs or real company, customer or personal data. Use fictitious names (Contoso, Northwind, Acme) in tests and demo data.

## Setup

Node.js 24 or newer is required.

```bash
npm ci
npm run typecheck
npm run lint
npm test
npm run build
```

`npm run dev` starts the server with reload and the web app with hot reload. See the README for details, including demo mode, which runs the whole UI without any account.

## Pull requests

- Keep each pull request to one change, with tests for what it does.
- `npm run typecheck`, `npm run lint` and `npm test` must pass (CI runs them).
- When you add an endpoint the UI calls, add its simulated counterpart in `web/src/demo/fixtures` too.
- By contributing you agree that your work is released under the [MIT License](LICENSE).
