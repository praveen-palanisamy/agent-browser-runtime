# Contributing

Bug reports, providers, docs, and strategy examples are all welcome.

## Setup

```bash
git clone https://github.com/praveen-palanisamy/agent-browser-runtime.git
cd agent-browser-runtime
npm install
npm run browsers:install   # once, for the browser suite
npm run ci:check           # lint + typecheck + unit tests + pin check
```

Requirements: Node ≥ 22 (CI, the Action and `.node-version` use 24 — `fnm use` picks it up automatically). Docker is only needed for the image smoke test.

## Commands

| Command | What |
|---------|------|
| `npm test` | Unit tests — no browser, sub-second |
| `npm run test:browser` | Real Chromium smoke tests (auto-skip if Chromium missing) |
| `npm run lint` / `npm run format` | Biome check / fix |
| `npm run typecheck` / `npm run build` | tsc |
| `node scripts/check-playwright-pin.mjs` | Dockerfile base image == locked `playwright-core` |
| `node scripts/check-action-manifest.mjs` | `action.yml` satisfies GitHub Marketplace listing rules |
| `node scripts/release.mjs --bump=patch` | Bump version + CHANGELOG (used by the release workflow) |
| `npm run site:build` / `npm run site:serve` | Build / preview the GitHub Pages site (`site/dist`) |
| `node scripts/site-og.mjs` | Re-render the social card `site/src/og.png` (needs Chromium) |

## Pull requests

1. Branch from `main`; keep PRs focused.
2. Add or update tests. Provider changes should include a unit test with a fake `fetch`/handle and, where practical, a browser-suite case.
3. `npm run ci:check` must pass.
4. Update `README.md`, `docs/`, and the `Unreleased` section of `CHANGELOG.md`.
5. Never commit session state, cookies, or tokens — including in fixtures.

## Releases

`release.yml` (manual, choose bump) only commits the version + changelog to `main` (no tag). When `ci` is green, `release-on-green.yml` creates `vX.Y.Z` if needed, drafts the GitHub Release, and moves the floating `v0` Action tag. **Publishing the draft** triggers `publish-npm.yml` (npmjs via Trusted Publishing with provenance, plus GitHub Packages) and `publish-image.yml` (multi-arch GHCR). `pages.yml` deploys only from `main` (so it matches the default github-pages environment rule); release bumps already redeploy the site via the `package.json` path filter. A hand-pushed semver tag also publishes packages.

`release.yml` pushes the bump with a GitHub App token because the `main` ruleset requires the `unit`, `browser`, `action` and `image` checks, which a fresh commit cannot have, and because a push made with `GITHUB_TOKEN` does not start `ci` (so `release-on-green` would never run). One-time setup by a repository admin:

1. **Create the App**: Settings → Developer settings → GitHub Apps → New GitHub App. Any name (e.g. `abr-release-bot`); homepage = the repository URL; uncheck **Webhook → Active**. Repository permissions: **Contents: Read and write** (Metadata: Read-only is added automatically); nothing else. "Only on this account".
2. **Install it** (App page → Install App) on this account with **Only select repositories → agent-browser-runtime**.
3. **Private key**: App page → General → Private keys → Generate a private key (downloads a `.pem`). Note the **Client ID** on the same page.
4. **Secrets**: repository Settings → Secrets and variables → Actions → New repository secret: `RELEASE_APP_ID` = the Client ID (the numeric App ID also works), `RELEASE_APP_KEY` = the full `.pem` contents. Delete the local `.pem` afterwards.
5. **Ruleset bypass**: repository Settings → Rules → Rulesets → `main` → Bypass list → Add bypass → the App → mode **Always** → Save.

Then run **Actions → release → Run workflow** and pick the bump.

## Layout

```
src/platform.ts       PlatformId
src/core/             contracts, AgentPoster, SessionCaptureManager, InMemorySessionStore
src/providers/        playwright (local + CDP), steel, kernel
src/service/          config, runner, HTTP server, live-view proxy, serialization
src/client/           AgentRunnerClient (no Playwright)
src/protocol.ts       wire types + routes
src/cli.ts            serve / health / probe / post (--local runs in-process)
src/attribution.ts    project identity surfaced in /healthz, Server header, CLI
action.yml            composite GitHub Action (probe | post)
examples/             demo strategy module + session fixture
site/                 GitHub Pages source (site/src) and build output (site/dist, ignored)
__tests__/            unit (default) and browser/ (Chromium) suites
```
