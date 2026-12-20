<div align="center">

<img alt="Lunal" src="web/public/logo.png" width="120">

### LUNAL

**Lunal** is an open-source platform to run your coding agents in the cloud on your own subscriptions. Bring your own agent (Claude Code, Codex and more) and your own sandbox provider, and let it work on your repos while you're away.

[![License](https://img.shields.io/badge/license-FSL--1.1--MIT-blue.svg)](LICENSE.md)
[![PRs Welcome](https://img.shields.io/badge/PRs-welcome-orange.svg)](https://github.com/lunal-cloud/lunal/pulls)
![TypeScript](https://img.shields.io/badge/TypeScript-100%25-3178c6.svg)
[![GitHub stars](https://img.shields.io/github/stars/lunal-cloud/lunal?style=social)](https://github.com/lunal-cloud/lunal)

[Website](https://lunal.cloud) · [App](https://app.lunal.cloud) · [Changelog](https://lunal.cloud/changelog) · [Discord](https://discord.gg/3jJSy3HWX9) · [X](https://x.com/uselunal) · [Instagram](https://www.instagram.com/uselunal)

</div>

---

Start a few tasks, close your laptop, and come back to diffs. Each task runs in a cloud sandbox on **your** provider account, with agents signed in on **your** plans (a Claude or ChatGPT subscription, a Copilot seat, an API key). Lunal adds nothing to your agent or sandbox bill.

## Contents

- [Features](#features)
- [Supported agents](#supported-agents)
- [Supported sandbox providers](#supported-sandbox-providers)
- [How it works](#how-it-works)
- [Getting started](#getting-started)
- [Local development](#local-development)
- [Self-hosting](#self-hosting)
- [Repository layout](#repository-layout)
- [Tech stack](#tech-stack)
- [Contributing](#contributing)
- [License](#license)

## Features

- **Many agents, one sandbox.** Put several agents in one sandbox, each in its own chat, so one fixes a bug while another writes tests. Or give one agent several sandboxes, such as one per repo.
- **Your own subscriptions.** Sign agents in with the plans you already pay for, even several at once. Provider keys, API keys and logins are stored encrypted (AES-256-GCM).
- **Environments.** Up to 10 repos per environment, with setup and update scripts, per-repo scripts and environment variables. A sandbox reruns its scripts only when they change.
- **Browser previews with DevTools.** Open the app running at `localhost` inside the sandbox in a preview tab, then inspect elements and read console logs and network requests.
- **Computer use.** Every sandbox has a full Linux desktop. Your agent can click, type and open apps to try your app, and you can watch the same screen live.
- **Editor and terminal.** A Monaco editor and real terminals in the browser, with tabs for files, chats and terminals.
- **Files, search and Git.** Browse the file tree, search code, see the diff, commit, switch branches and open pull requests through a GitHub App.
- **Work saved and restored.** Idle sandboxes pause on their own. With snapshots on, uncommitted changes and agent sessions come back when you return.
- **Works on phones.** The whole app is responsive, with touch-friendly menus, sheets and a swipeable sidebar.
- **Your own way.** Light and dark themes, wallpapers, a command palette and keyboard shortcuts you can change.

## Supported agents

13 agents are built in. Each runs on its own SDK or, where the agent supports it, the [Agent Client Protocol](https://agentclientprotocol.com) (ACP).

| Agent | Runs on | Signs in with |
| --- | --- | --- |
| Claude Code | Claude Agent SDK | Claude subscription or Anthropic API key |
| Codex | `codex app-server` | ChatGPT plan or OpenAI API key |
| OpenCode | OpenCode SDK and server | OpenCode Go or Zen, ChatGPT or Copilot plan, or a model provider |
| GitHub Copilot | Copilot SDK | Copilot plan (GitHub sign-in or a fine-grained token) |
| Grok Build (Cursor) | Cursor SDK | Cursor plan (Cursor API key) |
| Pi | Pi SDK | ChatGPT or Copilot plan, or a model provider |
| Muse Code | Muse SDK | Meta API key |
| Gemini CLI | ACP | Google account or Gemini API key |
| Qwen Code | ACP | Model Studio (DashScope) API key |
| Goose | ACP | The model provider you pick |
| Kimi | ACP | Kimi membership or Moonshot API key |
| Kiro | ACP | Kiro Pro plan or above (Kiro API key) |
| Antigravity | ACP | Gemini API key |

**Plus the ACP Registry.** One more entry runs any agent from the public [ACP Registry](https://agentclientprotocol.com). That's 46 agents today, every one runnable on Linux, and the list refreshes hourly.

## Supported sandbox providers

Any Linux machine that can run a command works. Lunal installs its daemon when a sandbox starts if the image doesn't already have it. These 21 providers are built in:

Agent37 · Beam · Blaxel · Boat · CodeSandbox · CreateOS · Daytona · Freestyle · Islo · Koyeb · LangSmith Sandboxes · Maritime · Modal · Morph · Northflank · Sprites · Superserve · Tensorlake · Unikraft Cloud · Upstash Box · Vercel Sandbox

An E2B adapter is included but turned off for now. Adding a provider means writing an adapter in `core/src/sandbox/providers/` and listing it in `core/src/sandbox/registry.ts`.

## How it works

```mermaid
flowchart LR
  subgraph Browser
    web["web<br/>React app"]
  end
  subgraph Server
    core["core<br/>API + gateways"]
    db[("Postgres")]
  end
  subgraph Provider["Your sandbox provider"]
    daemon["daemon<br/>in each sandbox"]
    agents["Coding agents<br/>Claude Code, Codex, ACP…"]
  end
  web -- "REST + WebSocket" --> core
  core --- db
  daemon -- "WebSocket (dials out)" --> core
  core -- "provider API, your key" --> Provider
  daemon --> agents
```

1. **You start a task** in the web app: an environment (repos and scripts), a sandbox provider and size, and an agent.
2. **Core starts a sandbox** through the provider's API with your key. Providers that take an image (Modal, Daytona, Vercel) start from the prebuilt [sandbox image](core/sandbox-image/Dockerfile): Debian, common toolchains, the daemon and a desktop that's off until first opened. On the rest, the daemon is installed when the sandbox starts.
3. **The daemon dials core** over a WebSocket. Core reaches it at `SANDBOX_API_URL`, so the sandbox needs no open inbound ports. Core gives the daemon its repos, scripts and agent logins.
4. **The daemon drives the agents** and streams their messages, tool calls and permission requests back to core. It also serves the files, terminals, Git, search and ports that core needs.
5. **Core relays it all to the browser.** It also proxies previews of the sandbox's servers (`PREVIEW_BASE_URL`), DevTools and the desktop.
6. **When the sandbox goes idle** it pauses, or is saved and removed. Snapshots (in Cloudflare R2) bring your changes and sessions back on the next visit.

The wire protocol between core and the daemon is in [`shared/src/daemon-protocol.ts`](shared/src/daemon-protocol.ts).

## Getting started

The quickest way in is the hosted app at **[app.lunal.cloud](https://app.lunal.cloud)**. Setup is free. You pay once to run unlimited tasks ([pricing](https://lunal.cloud/pricing)).

1. **Sign in** and go through onboarding.
2. **Connect a sandbox provider** in Settings with your API key for that provider.
3. **Connect GitHub** so agents can clone your repos, push branches and open pull requests.
4. **Sign in your agents.** Paste an API key, or use your subscription with `lunal-cli` (below).
5. **Create an environment** with your repos and their setup scripts, then **start a task**.

### GitHub access

In the environment editor, choose access to repository contents, issues and pull requests. Contents and pull requests default to read and write where you can push. Issues start off. To list issues, enable **Issues → Read** and make sure the GitHub App installation has approved that permission.

Run `gh issue list` or `gh pr list` inside a checkout, or use `-R owner/repo` to select another attached repository. Lunal requests a fresh single-repository token for each command. The standard image includes GitHub CLI. Install it in your setup script if your provider image lacks it.

Changes apply to newly issued credentials. Existing tokens may work for up to an hour. These controls limit the permissions Lunal requests from GitHub. GitHub permissions can overlap, and personal credentials such as `GH_TOKEN` or `GITHUB_TOKEN` have their own access.

### `lunal-cli`

[`lunal-cli`](https://www.npmjs.com/package/lunal-cli) signs a coding agent in with your own plan and prints a login for you to paste into Lunal:

```sh
npx lunal-cli login claude        # also: codex, gemini, opencode, pi, kimi, copilot
npx lunal-cli login codex --device  # sign in with a device code, for remote machines
```

Each login is made fresh in a throwaway folder, so the agent on your machine stays signed in as it was. Nothing is sent anywhere: the CLI only prints the login.

## Local development

You need Node.js 24, pnpm 10 (via `corepack enable`), Bun (for the daemon), macOS or Linux (WSL on Windows), and a [Clerk](https://clerk.com) app (the free tier is enough).

```sh
pnpm dev:setup     # installs, writes the .env files, starts the local database, migrates
pnpm dev           # web on http://localhost:3000, core on http://localhost:4000
pnpm dev:doctor    # if something's off: checks tools, .env files, the database and ports
```

Then add your Clerk keys: `CLERK_SECRET_KEY` and `CLERK_PUBLISHABLE_KEY` in `core/.env`, and `VITE_CLERK_PUBLISHABLE_KEY` in `web/.env`. To run real tasks, expose core with a tunnel (`cloudflared tunnel --url http://localhost:4000`) and set `SANDBOX_API_URL` to the tunnel's URL.

Useful scripts, all run from the repo root:

| Script | What it does |
| --- | --- |
| `pnpm dev` | Runs web and core together. |
| `pnpm dev:landing` | Runs the website (Astro). |
| `pnpm check` | Typechecks every package, lints web, runs the tests. |
| `pnpm test` / `pnpm test:watch` | Runs the Vitest tests (`--project core` runs one package). |
| `pnpm db:start` / `pnpm db:stop` | Starts or stops the local Postgres (Prisma dev). |
| `pnpm db:migrate` / `pnpm db:studio` | Creates a migration / opens Prisma Studio. |
| `pnpm build` | Builds every package. |

[CONTRIBUTING.md](CONTRIBUTING.md) covers setup by hand, running the daemon against your local core, tests, database changes and pull requests.

## Self-hosting

Lunal is three deployable pieces. Every variable is documented in [`core/.env.example`](core/.env.example), [`web/.env.example`](web/.env.example) and [`landing/.env.example`](landing/.env.example).

**Core (API).** Any Node 22+ host with Postgres, such as Railway or Render.

```sh
pnpm install --frozen-lockfile
pnpm build:core      # builds @lunal/shared and core
pnpm db:deploy       # applies migrations
pnpm start:core
```

| Variable | Needed | What it's for |
| --- | --- | --- |
| `DATABASE_URL` | Yes | Postgres. |
| `CLERK_SECRET_KEY`, `CLERK_PUBLISHABLE_KEY` | Yes | Sign-in. |
| `CREDENTIALS_ENCRYPTION_KEY` | Yes | 32 random bytes, base64. Encrypts provider keys and agent logins. Never rotate it without re-encrypting. |
| `WEB_ORIGINS` | Yes | The app's origin first, then the website's if it sells licenses. |
| `SANDBOX_API_URL` | Yes | This server's public URL, as sandboxes reach it. |
| `TRUST_PROXY` | Behind a proxy | `1` on Railway, Render and similar. |
| `PREVIEW_BASE_URL` | For previews | A wildcard DNS record (`*.preview.example.com`) pointing at core. |
| `GITHUB_APP_*` | For GitHub | A GitHub App to clone repos and open PRs (all of its values or none). |
| `R2_*` | Recommended | Cloudflare R2 for uploads, daemon binaries and saved work (all of its values or none). |
| `BILLING_ENABLED`, `POLAR_*` | No | Paid licenses through Polar. Off: anyone can start tasks. |
| `ADMIN_API_KEY` | No | Turns on the admin API at `/admin/v1`. |

**Web (app).** A static build. In production it's a Cloudflare Worker serving `web/dist` (`web/wrangler.jsonc`):

```sh
cd web && pnpm run build:cloudflare && npx wrangler deploy
```

Set `VITE_API_URL` (core's URL plus `/api`) and `VITE_CLERK_PUBLISHABLE_KEY` at build time. The hosted values are in `web/.env.production`.

**Landing (website).** Optional. An Astro site on Cloudflare Workers (`landing/wrangler.jsonc`), built with `pnpm run build:cloudflare` in `landing/`.

**Sandbox image.** `.github/workflows/sandbox-image.yml` builds and publishes [`core/sandbox-image/Dockerfile`](core/sandbox-image/Dockerfile). Set `SANDBOX_IMAGE` to use your own build instead of the public one.

## Repository layout

A pnpm workspace:

| Folder | What it is | Runs on |
| --- | --- | --- |
| [`web/`](web) | The app: React 19, Vite, Tailwind v4, Monaco, xterm. | Browser (Cloudflare Workers) |
| [`core/`](core) | The API: Express, Prisma and Postgres. Starts sandboxes, stores credentials, relays daemons, previews and the desktop. | Node |
| [`daemon/`](daemon) | Runs inside each sandbox: agents, terminals, files, Git, ports. Compiled to a single binary. | Bun |
| [`shared/`](shared) | Types and the daemon protocol shared by web, core and the daemon (`@lunal/shared`). | Anywhere |
| [`cli/`](cli) | `lunal-cli` on npm: signs agents in with your plans. | Node |
| [`landing/`](landing) | The website, [lunal.cloud](https://lunal.cloud) (Astro). | Cloudflare Workers |
| [`scripts/`](scripts) | `dev:setup` and `dev:doctor` for contributors. | Node |

[`design.md`](design.md) holds the app's design rules, and [`CHANGELOG.md`](CHANGELOG.md) has every release.

## Tech stack

- **Frontend:** React 19, React Router 7, TanStack Query, Tailwind CSS v4, Framer Motion, Monaco Editor, xterm.js, Clerk.
- **Backend:** Node, Express 5, Prisma, Postgres, WebSockets, Clerk, Polar (billing), Cloudflare R2.
- **Sandbox:** Bun (daemon), the Claude Agent SDK, the Codex app server, the Agent Client Protocol, and a Debian image with a desktop.
- **Website:** Astro.
- **Tooling:** TypeScript everywhere, pnpm workspaces, Vitest, oxlint, GitHub Actions.

## Contributing

Contributions are welcome. [CONTRIBUTING.md](CONTRIBUTING.md) covers local setup, tests and pull requests. For anything bigger than a small fix, [open an issue](https://github.com/lunal-cloud/lunal/issues/new/choose) first. Questions are welcome on [Discord](https://discord.gg/3jJSy3HWX9).

## Star History

<a href="https://star-history.com/#lunal-cloud/lunal&Date">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://api.star-history.com/svg?repos=lunal-cloud/lunal&type=Date&theme=dark">
    <source media="(prefers-color-scheme: light)" srcset="https://api.star-history.com/svg?repos=lunal-cloud/lunal&type=Date">
    <img alt="Star History Chart" src="https://api.star-history.com/svg?repos=lunal-cloud/lunal&type=Date">
  </picture>
</a>

## License

[FSL-1.1-MIT](LICENSE.md): the Functional Source License. You can use, change and self-host Lunal for anything except offering a competing product, and each version becomes MIT-licensed two years after its release.

## Credits

Icons by [Jiggicons](https://jiggicons.com). File icons from [Material Icon Theme](https://github.com/material-extensions/vscode-material-icon-theme).
