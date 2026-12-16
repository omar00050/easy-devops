# Easy DevOps — Roadmap

**Start here next session.** 1.4.8 is published and verified on three real servers (one Linux root install, two
Windows Server 2025 in Server mode). 1.4.3–1.4.7 are deprecated on npm. Two pieces of work are running:

- **1.4.9** (package): true service state and PM2 visibility on Windows Server, session-file EPERM, rename audit,
  dashboard shutdown, PM2 offer in the installers and on the first deploy. Report:
  `docs-rev/fix-report-1.4.9-hub-service-pm2.md`.
- **Hub Teams** (hub_backend + hub_frontend): Phase 6 below. Report: `docs-rev/teams-report.md`.

Then follow "Release plan" below, in order.

Where the workspace stands and what comes next, in the order it should be done. Updated 2026-11-26. `docs_refactor/` is the audit of 2026-11-07 and is **out of date** — most of its security findings have since been fixed; use this file instead.

The workspace holds four projects. `hub_backend/`, `hub_frontend/` and `docs/` each have their own git repository and are kept here for development only.

| Project | What it is | State |
|---|---|---|
| root (`src/`) | The `easy-devops` npm package: CLI, local dashboard, daemon, Hub agent | `1.4.8` published and verified on real servers; `1.4.9` in progress |
| `hub_backend/` | Hub API + agent socket (Express, Prisma, SQLite for now) | `0.2.2`; working, one account per user; Teams in progress |
| `hub_frontend/` | Hub web UI (Next.js) | `0.1.3`; working, one account per user; dashboard parity done; Teams in progress |
| `docs/` | Documentation and landing site (Next.js) | `1.1.0`; CI builds it; no ESLint config yet |

---

## Versioning policy

### 1.4.0 — everything in CHANGELOG `[1.4.0]`

- Remaining before release: the real-server tests (the manual plans in `docs-rev/fix-report-4.md` and `docs-rev/fix-report-5.md`), the first CI run after `ci.yml` is restored, the GitHub release `v1.4.0`, and `npm publish`.
- On Linux, re-run the sudo permissions script after upgrading. The grant is now exactly five fixed `systemctl … nginx` commands; the old rules were wider (CHANGELOG `[1.4.0]`, "Upgrading from 1.2/1.3").

### 1.4.x — bug fixes only

No new features, no breaking contract change.

1. [ ] **Possible real bug, verify first:** on Linux, `stopDashboard` may refuse the real dashboard pid (its command-line matcher fails in the security-hardening suite on ubuntu), which would break Settings > Update on Linux servers. Verify on a Linux server; fix if real.
2. [x] **Windows Server-mode service fixes now in 1.4.1:** WinSW name, backup path, Personal mode on Windows Server, sc.exe, status vs Windows, restart counting, install wait, repair while running, hub state in Server mode, real elevation check, troubleshooting page. (1.4.1, CHANGELOG `[1.4.1]`.)
3. [ ] Status shows a clean restart correctly on a real Windows Server — verified only after the user's real test of 1.4.1.
4. [ ] The six Linux e2e failures listed under Standing debt, when root CI is restored.
5. [ ] Verify `ezz update` on a real Windows machine (Personal and Server mode): the CLI runs from the npm folder it replaces and holds better_sqlite3.node open, so it may hit EBUSY; if it does, run the npm step from a detached process after the CLI exits, as the dashboard update worker does (`src/dashboard/updateWorker.js`).
6. [x] **Hub SSL issue/delete (1.4.2):** the server already granted `ssl.issue` and `ssl.delete`, but the Hub only offered renew. The Hub SSL page now issues (HTTP-01 only; DNS-01/wildcard stays server-only with the reason shown) and deletes (refused while in use, with the domains that use it), and the Hub domain form matches the dashboard's, including Create certificate. The agent's delete was also made traversal-safe. The PIN one-time run for these actions stays in 1.5.0. (CHANGELOG `[1.4.2]`, `docs-rev/progress-7.md`.)
7. [x] **Deployment run view parity (1.4.3):** the dashboard's app detail shows the real current stage and the same stage bar as the Hub (Fetch > Settings > Pre > Install > Build > Migrate > Start > Health > Post > Finish; done, current, failed, skipped), fed by the run record's new `stage` and `skippedStages`; one stage list per app, same names and order. The dashboard also gained the Hub's Environment tab. (CHANGELOG `[1.4.3]`, `docs-rev/progress-8.md`.)

### 1.4.5 — security audit follow-up · DONE

The findings deferred from `docs-rev/security-audit-codex-easy-devops.md` are
implemented and covered by tests.

- [x] **EZ-09** — Redact deployment secrets before persistence and never serve unverifiable old-format logs.
- [x] **EZ-10** — Verify the Windows Node installer in a private attempt directory before running it.
- [x] **EZ-11** — Restrict Linux permission setup to dedicated, verified Easy DevOps and nginx roots.
- [x] **EZ-12** — Delete only certificate artifacts recorded in the managed-file manifest.
- [x] **EZ-13** — Bundle and hash-pin Linux installer helpers and refuse mutable nvm downloads.
- [x] **EZ-14** — Make the dashboard loopback-only and require HTTPS for remote proxy and Hub access.
- [x] **EZ-16** — Bound log tails, build capture and incomplete-line buffers.
- [x] **EZ-17** — Count concurrent setup-code failures atomically.
- [x] **EZ-18** — Enforce the Hub pairing response limit as the body streams.
- [x] **EZ-19** — Send an explicit safe domain projection to the Hub.
- [x] **EZ-20** — Require `deploy.logs` before sending deployment diagnostics.

### 1.4.6 – 1.4.8 — upgrade safety · DONE

- 1.4.6 and 1.4.7 broke real servers: empty DACLs on the Windows runtime/bin files (administrator locked out),
  silent update exit, a stale "stopped by you", a malformed systemd unit, the old updater never running the new
  version's setup, and in 1.4.7 a read-back that parsed only the last 64 KB of a 10,700-file icacls listing.
- 1.4.7 added `ezz service recover`, the updater hand-off, heartbeat-verified rollback, version-drift warnings,
  retry on Windows state-file renames and the upgrade fixtures. (`docs-rev/fix-report-1.4.7.md`.)
- 1.4.8 fixed the read-back (streamed, one /T pass, ~5 s), install resume, leftover ProgramData data (adopt or set
  aside), no Personal launcher on Server editions, truthful status, `--import` instead of `--experimental-loader`,
  `shell.js` output modes (`tail`/`full`/`stream`), root without sudo on Linux, a silent ACME timeout exit, the SSL
  and daemon lock races, and a test runner that counted cut-off suites as passed.
  (`docs-rev/fix-report-1.4.8.md`.)
- 1.4.3–1.4.7 are deprecated on npm: "Update to 1.4.8, then run: ezz service recover".

## Release plan (in this order)

| Release | Content | Where |
|---|---|---|
| **1.4.9** (running) | Windows Server: the agent reports the true service state from inside the service; the agent, dashboard, CLI and Hub deploys use the operator's standard PM2 (no Easy DevOps PM2, no migration); session-file EPERM retry and an audit of every rename/atomic write; dashboard shutdown timeout; PM2 offer in `install.sh`/`install.ps1` and on the first deploy | Package (Hub display changes follow after Teams) |
| **Hub Teams** (running) | Phase 6 below | Hub |
| **1.4.10** | (1) Reject unknown domains with an nginx catch-all `default_server` (80: `return 444`; 443: `ssl_reject_handshake on`, or a self-signed fallback on nginx < 1.19.4), as an option in the dashboard, the Hub (nginx permission) and the CLI: on by default for new installs, off with a recommendation for existing servers, with a list of unknown hosts seen recently; never two `default_server`, the distro default site backed up and disabled (not deleted), `nginx -t` before reload and restore on failure, Linux and Windows. (2) Verify and harden the raw nginx config editor: `nginx -t` with restore on failure, a backup per edit with one-click restore, a diff before saving, moved under "Advanced", and a warning before the domain form overwrites a hand-edited file. (3) Certificate renewal hardening (challenge on 443, "this nginx does not route the challenge" fix, served-certificate check, alerts, never stopping nginx), certificate deletion when in use, operator access to the nginx/SSL folders on Windows Server, CLI coverage, agent action log and app-scoped process control. The nvm and nvm-windows digests stay `TODO(owner)` (owner decision 2026-12-15, moved to 1.4.11). The Windows Server operator helper moved to 1.4.11 (`docs-rev/operator-contract.md`). | Package + Hub UI |
| **1.4.11** | (0) The Windows Server operator helper (`ezz operator`, PowerShell-hosted pipe; `docs-rev/operator-contract.md`) and the reviewed nvm/nvm-windows digests. (1) Versioned runtime: `runtime/<version>/`, the service definition switched to the new folder, instant rollback to the previous one, never copying over a running runtime. (2) Root CI restored with a Linux job and a Windows job (`node e2e/run.mjs --windows-only`); publishing only after both pass. (3) Optional `node_modules` sharing between releases to save disk: reuse only when the lockfile, `package.json`, Node version, OS/arch and package manager version all match exactly; any difference forces a full install; generated folders (`.prisma`, `.cache`) are copied, not linked; no sharing when a build step writes into `node_modules`; hardlinks on the same volume, falling back to a normal install; the deploy log says which happened. Off by default. | Package + CI |
| **Security audit** | `security-audit-full.md` (package + hub_backend + hub_frontend, cross-boundary), after Teams so it covers it; then fix what it finds | All |
| **1.5.0** | "Hub control and safety" (phase below) | Package + Hub |
| **1.6.0** | Security release: supply-chain checks (section below) + server security (firewall, SSH protection, run apps as a normal user; section "Server security") | Package + Hub |
| **1.7.0** | Databases: PostgreSQL and MySQL (section "Databases") | Package + Hub |
| **2.0** | Code reorganisation (section "2.0") | Package |
| **Last** | Object storage (S3) and optional Docker | Package + Hub |

The later phases (DNS and notifications, runtimes, Junior mode, before the Hub is public) are placed between these
as they become ready; their order below still holds.

### Release process (decision)

- `npm-publish.yml` is manual (`workflow_dispatch`). It runs the dashboard UI checks (typecheck, lint, build), builds the UI, checks the package contents (`dist/ui/index.html` present, no UI sources), and publishes with `--ignore-scripts`.
- The e2e suites are run locally (`npm test`) before publishing, until the root CI is restored (1.4.11). The report
  must give pass **and skip** counts per suite; Windows-only groups must have run on Windows.
- **Any release that touches the service, installers, permissions, the updater or data migration is tested from
  an `npm pack` candidate (`.tgz`, sha256 checked) on a real Linux server and a real Windows Server before it is
  published** (`docs-rev/release-checklist.md`, "Testing a candidate before publishing"). Learned from 1.4.6/1.4.7.
- A security fix that breaks install, update, repair or locks out SYSTEM/Administrators is a failed fix.

## Phase 1 — Housekeeping · DONE

- [x] README matches the product (React dashboard, proxy-mode HTTP-01, automatic renewal, first-run password/setup code). (`README.md`; CHANGELOG `[1.4.0]`.)
- [x] This roadmap replaces `docs_refactor/` as the status of record. (This file.)
- [x] Old working files (`docs-old/`, `phases/`, `docs_refactor/`, `memory.md`, autopilot scripts and logs, old `specs/`) are **kept as they are**, by decision. (All still present at the workspace root.)

## Phase 2 — Things that did not work as specified · DONE

- [x] Hub domain health is a real probe, not the `enabled` flag. (`src/core/jobs/monitors.js`; `src/core/hub/agent.js` `domain:health`; `hub_backend/src/lib/agentServer.ts` stores the real `healthStatus`.)
- [x] `Metric.nginxStatus` records the real nginx state. (`hub_backend/prisma/schema.prisma`; `hub_backend/src/lib/agentServer.ts`; `hub_backend/src/lib/metrics.ts`.)
- [x] `core/cert-operations.js` no longer imports from `cli/`. (No `cli/` import in that file.)
- [x] A renewal keeps the certificate's names (`www`) and reloads nginx. (`src/core/cert-renewal.js`; README "Automatic renewal".)

## Phase 3 — Automatic certificate renewal · DONE

- [x] The daemon renews HTTP-01 certificates 7 days before expiry. (`src/core/cert-renewal.js`, `DEFAULT_AUTO_RENEW_DAYS = 7`.)
- [x] Setting in dashboard and CLI: on by default, window 1–30 days. (`src/core/cert-renewal.js`; `src/cli/menus/settings.js`; `src/dashboard/controllers/settingsController.js`.)
- [x] DNS-01 / wildcard certificates: warning only, and the warning says so. (`src/core/cert-renewal.js`, `dns-01` branch; README.)
- [x] Notifications for "renewed" and "renewal failed". (`src/core/cert-renewal.js`, `report()`.)
- [x] `e2e/cert-renewal.test.mjs`. (File present.)

Not done, and worth deciding:

- [ ] Per-domain opt-out (`ssl.autoRenew: false`). The global switch exists; a per-domain one needs a field in the domain form and the validator.
- [ ] Run one real renewal against Let's Encrypt **staging** on a Linux and a Windows server. The decisions are tested; the ACME exchange itself cannot be in CI.

The old "DNS-provider APIs (Cloudflare first)" item moved to "DNS and notifications" below.

## Phase 4 — Deployments (CI/CD), stage 1 · DONE

The local half: everything works with no Hub at all.

- [x] `core/deploy/` — `ez.json` + package.json defaults (`ezfile.js`), the app registry (`apps.js`), the on-disk store and per-app lock (`store.js`), the engine (`engine.js`), the deploy hook (`hookServer.js`), the GitHub workflow generator (`github.js`). (All files present.)
- [x] Releases, PM2 as the runner, health check, automatic and manual rollback. (CHANGELOG `[1.4.0]`, "Deployments".)
- [x] Private repositories: per-app deploy key, or access token. (CHANGELOG `[1.4.0]`, "Deploy keys in one step".)
- [x] Per-app environment variables. (CHANGELOG `[1.4.0]`, "Deployments"; `src/core/deploy/engine.js`.)
- [x] Option A — GitHub Actions calls the deploy hook, exposed through a domain (nginx) or directly. (CHANGELOG `[1.4.0]`, "Deployments".)
- [x] Dashboard: the Deployments page, with the GitHub setup steps. (`src/dashboard/ui/src/pages/DeploymentsPage.tsx`; `AppSetupTabs.tsx`.)
- [x] Ordered deploy steps, runtime field, presets, drag reorder and the step switch. (CHANGELOG `[1.4.0]`, "Deployments: ordered steps, runtimes and presets"; `docs-rev/fix-report-5.md` §1–3.)
- [x] Contract 2.4.0 and `e2e/deploy.test.mjs`. (CHANGELOG `[1.4.0]`, "Deployments"; test file present. Current contract is 2.18.0.)

Decisions taken here that the constitution should record (CLAUDE.md "Hard rules"):

- **The daemon may open one port, opt-in:** the deploy hook. Off by default, loopback by default, only `/.ez-deploy/`, per-app token. Every dashboard `/api` route is still behind the session gate — rule 11 is unchanged.
- **`core/shell.js` has a second entry point,** `runCommandLine()`, for commands a user wrote. It is still the only module that spawns.
- **Deployment state is files, not database rows** (runs, logs, lock, live-release pointer), because two processes write it and `good.db` has no compare-and-swap. The app registry stays in the database.

Not done in stage 1:

- [ ] **Verify on real machines.** The pipeline is tested end to end on Linux with a stand-in for PM2. Not yet run against a real PM2, on Windows (PowerShell quoting of the git commands, OpenSSH's permission check on a deploy key under `ProgramData`), or through a real nginx location.
- [ ] Zero-downtime for fork mode. Cluster mode now reloads instead of restarting (CHANGELOG `[1.4.0]`, "Cluster mode"); a fork app still stops before the new one starts. (`src/core/deploy/engine.js` says this explicitly.)
- [ ] Static sites served by nginx straight from a release (no process). (CHANGELOG `[1.4.0]` says it is still not offered.)
- [ ] A CLI: `ezz deploy <app>`, `ezz deploy list`. The engine is in core, so this is a thin menu. (No deploy command in `src/cli/`.)
- [ ] Deployment events on the notification settings page (today each app picks its channels in its own form). (`src/dashboard/ui/src/pages/NotificationsPage.tsx` has no deployment event.)

## Phase 5 — Deployments, stage 2: the Hub · DONE

- [x] Agent telemetry `deploy:apps` — the public view: no environment values, no credentials. (`src/core/hub/agent.js`; CHANGELOG `[1.4.0]`.)
- [x] `hub:manageDeploy`, gated per action by six permissions (`deploy.run`, `.rollback`, `.logs`, `.manage`, `.env`, `.ci`), all off by default. (`src/core/hubPermissions.js`; `hub_backend/src/Types/index.ts`.)
- [x] Option B: `POST /api/v1/hooks/deploy/<serverId>/<app>` on the Hub, relayed over the agent socket. The app's own token, verified by the server; the Hub stores nothing. (`hub_backend/src/routes/api/v1/hooks.ts`; `hooks.test.ts`.)
- [x] Hub UI: a Deployments section on the server page. (`hub_frontend/src/components/servers/DeploySection.tsx`.)
- [x] Automatic GitHub setup (secrets, workflow file, deploy key), next to the manual steps. Adds `tweetnacl` and `blakejs` — an explicit decision (rule 7). (`src/core/deploy/githubApi.js`; `src/dashboard/controllers/deploymentsController.js`; `package.json`.)
- [x] Contract 2.5.0; tests in `e2e/deploy.test.mjs` and `hub_backend` (`src/routes/api/v1/hooks.test.ts`). (Both files present.)
- [x] Deploy keys in one step. (CHANGELOG `[1.4.0]`, "Deploy keys in one step"; `docs-rev/fix-report-3.md`.)
- [x] Live deployment progress through the Hub. (CHANGELOG `[1.4.0]`, "Live deployment progress through the Hub"; `src/core/hub/deployProgress.js`.)
- [x] Link a domain with SSL, with live stages. (CHANGELOG `[1.4.0]`, "Link a domain with SSL"; `docs-rev/fix-report-3.md`; `src/core/deploy/domainLink.js`.)

Not done:

- [ ] **Run it for real.** Tested with a stand-in for PM2 and a stand-in for api.github.com. Still to do against a real PM2, a real repository, a real Hub, and on Windows.
- [ ] The Hub does not persist the app list; it shows what the agent last pushed. Teams will need it stored (below).
- [ ] Automatic GitHub setup from the Hub (today it is in the server's own dashboard only). (`hub_frontend` GitHub tab shows setup steps; no "apply for me" action.)
- [ ] Everything listed as not done under stage 1 (zero-downtime for fork mode, static sites, a CLI).

## Phase 5b — Domains, folders and guidance for deployments · DONE

- [x] Link an app to a domain (new or existing), optional certificate, and the domain follows the app's port. (`src/core/deploy/domainLink.js`; CHANGELOG `[1.4.0]`.)
- [x] Deleting an app asks what to do with its domain. (`src/core/deploy/hubCommands.js`, `deleteDomain`; `src/dashboard/controllers/deploymentsController.js`.)
- [x] `deployDir` setting (`ez_deploys`); every app keeps the folder it was created in. (`src/core/deploy/store.js`.)
- [x] Move an app: stop in PM2 → move → start again. (`src/core/deploy/hubCommands.js`, `case 'move'`; `hub_frontend/src/components/servers/deploy/AppDetailModal.tsx`.)
- [x] ez.json guide tab and a "how it works" for the GitHub flow. (`src/dashboard/ui/src/components/deployments/AppSetupTabs.tsx`.)
- [x] The same actions from the Hub. (`hub_frontend/src/components/servers/deploy/`; `src/core/deploy/hubCommands.js`.)

## Phase 5c — The rest of the 1.4.0 cycle · DONE (except as noted)

Deployments and SSL:

- [x] Zero-downtime switching in cluster mode only: `pm2 reload` overlaps workers. (`src/core/deploy/engine.js`; CHANGELOG `[1.4.0]`, "Cluster mode".)
- [x] SSL preflight and live stages: DNS, IPv6, HTTP path and Cloudflare checked before ACME; nine stages in dashboard, CLI and Hub. (`src/core/ssl/preflight.js`, `src/core/ssl/progress.js`; CHANGELOG `[1.4.0]`, "SSL: a preflight, live stages and an honest certificate list"; `e2e/ssl-preflight.test.mjs`.)
- [x] GitHub secrets and the workflow committed through GitHub's API. (`src/core/deploy/githubApi.js`; `src/dashboard/controllers/deploymentsController.js`, `githubApply`; `tweetnacl`/`blakejs` in `package.json`.)

Hub and UI:

- [x] Server-side metric bucketing and a real `range=all`. (`hub_backend/src/lib/metrics.ts`, `bucketSecondsFor`/`resolveMetricsWindow`; `hub_backend/src/controllers/servers.controller.ts`; `HUB_UI_NEEDS.md` §2.)
- [x] Password reset. (`hub_backend/src/Service/auth.ts`; `hub_backend/src/routes/api/v1/auth.ts`, `/forgot-password` and `/reset-password`; `hub_frontend/src/app/forgot-password` and `reset-password`.)
- [x] Hub parity with the dashboard: same sections, order, names and icons. (CHANGELOG `[1.4.0]`, "The Hub's server page is the dashboard's"; `docs-rev/fix-report-3.md`; audit in `docs-rev/ux-parity.md`.)
- [x] One channel picker in every form, with type badges and permission-disabled channels in the Hub. (CHANGELOG `[1.4.0]`, "Notifications: one channel picker in every form"; `docs-rev/fix-report-5.md` §4.)
- [x] `src/dashboard/ui/UI_NEEDS.md` has no open item: #1, #5, #9, #11–#13 are marked done, and #2, #3, #4, #6–#8, #10 are now pinned in `API-CONTRACT.md` (process logs §2.7, nginx logs §2.4, `sslPathWarning` §2.3, log replay §3.2).
- [x] `hub_frontend/HUB_UI_NEEDS.md`: items 1, 2 and 4–12 are Done. Item 3 (httpOnly cookie) stays open under "Before the Hub is public".
- [x] `docs-ui/` exists as local, gitignored agent knowledge, and every UI brief reads and updates it. (`docs-ui/README.md`; `.gitignore`; `AGENTS.md` in the root and `hub_frontend`; CLAUDE.md rule 30.)
- [ ] Record each channel's last test result. Today neither the dashboard API nor the agent reports it; the picker shows a badge only in mock data. (`docs-rev/fix-report-5.md`, "Open issues".)

CLI and release hygiene:

- [x] Pair with the Hub from the CLI: `ezz hub connect <link>`, `status` and `unlink`, one-time 5-minute link. (CHANGELOG `[1.4.0]`, "Pairing from the terminal"; `src/core/hubConnect.js`; `e2e/hub-connect-cli.test.mjs`.)
- [x] Clean CLI pages: breadcrumb, one Back/Exit, no escape bytes in a pipe or CI. (`src/cli/ui/page.js`; CHANGELOG `[1.4.0]`, "Clean CLI pages"; `e2e/cli-pages.test.mjs`.)
- [x] CHANGELOG cut to `[Unreleased]` (empty) and `[1.4.0] — 2026-11-19`. (CHANGELOG; `docs-rev/fix-report-4.md`, "Wave 3".)
- [x] The daemon test flake is fixed: the payload assertion matches its own `pid` instead of the first `nginx:status`. (`e2e/daemon.test.mjs`, lines 593–607.)
- [x] CI checks exist for `docs`, `hub_backend` and `hub_frontend`: docs build (`docs/.github/workflows/ci.yml`); backend typecheck, vitest and build (`hub_backend/.github/workflows/ez-deploy-ez-hub-backend.yml`); frontend lint, typecheck and build (`hub_frontend/.github/workflows/ez-deploy-ez-hub-frontend.yml`).
- [ ] Root CI is **not** done. `.github/workflows/ci.yml` is present locally but removed from git for now; its first ubuntu run failed six suites (Standing debt).

## Phase 1.5.0 — Hub control and safety · NEXT

### PIN (two functions)

- (a) Changing the permission tree from the Hub requires the PIN.
- (b) A command whose permission is off is not just disabled in the Hub: clicking it asks for the PIN and runs that one command once, while the permission stays off.
- Ordinary commands (restart, stop, deploy, delete) never ask for the PIN; they keep the normal confirmation.
- The PIN is set, changed and unlocked only on the server (dashboard or CLI), stored hashed on the server, verified by the agent, never stored by the Hub. It is bound to the exact command and payload it was entered for. At least 6 digits.
- Dashboard settings: attempt limit and lockout duration (configurable within safe bounds, for example 3–10 attempts), and "allow running disabled commands once with the PIN" on/off.
- One attempt counter for both functions.
- Every PIN use is logged on the server, with an optional notification.

### Hub screens now "managed on the server" become real

- ~~SSL issue and delete~~ — done in 1.4.2 (see 1.4.x item 6). What stays here: running them once with the PIN while `ssl.issue` / `ssl.delete` is off (PIN function b).
- Notification channels: add, edit, delete, test. Secrets are write-only — never stored or shown by the Hub, masked in the display, and "enter a new value" to change them.
- Server settings, except the most sensitive ones such as the dashboard password and bind address.
- Access log and PM2 logs: read-only, with secrets hidden.
- Service start/stop/restart. Warn that stopping the service disconnects the Hub.

### New permissions, off by default

Agreed in both permission maps with a test: `notifications.view`, `notifications.manage`, `settings.view`, `settings.manage`, `logs.access.view`, `process.logs.view`, `service.manage`, `doctor.run`.

### `ezz doctor`

A read-only health check: nginx and its config, ports 80/443, DNS of every domain against this server, certificates near expiry, sudo rules, the service, the Node runtime, disk space, the Hub link. Each problem comes with a fix. Also a "Health check" button in the dashboard and in the Hub.

### Remaining gaps closed in this phase

- The dashboard app form shows the steps resolved from `ez.json` (today it shows only the app's overrides; `docs-rev/fix-report-4.md`, "Open issues"; CHANGELOG `[1.4.0]` says it shows an inherit panel instead).
- The Hub's per-channel selection uses the new notifications permissions instead of `domains.edit`.
- Record each notification channel's last test result (passed/failed and when), so the channel picker's test badge shows on real channels in the dashboard and the Hub (today the API never reports it; `docs-rev/fix-report-5.md`).

## 1.6.0: Supply-chain security (dependency checks before install)

Agreed design (2026-11-20):
- Source: OSV.dev, called directly (no proxy through the Hub). Works with or without a Hub link.
  The advisory source is pluggable, so the Hub can be added later as an extra source (our own blocklist).
- When: after the code is fetched and BEFORE the install step, because malicious packages run at install time
  (postinstall scripts).
- What is checked: the lockfile (package-lock.json, yarn.lock, pnpm-lock.yaml; later requirements.txt/poetry.lock and
  the other ecosystems OSV covers), including transitive dependencies. With no lockfile: check the direct
  dependencies only and say the check is partial.
- Batched queries, results cached by lockfile hash, so a deploy is not slowed down.
- Severity and default policy:
  - malicious package: stop the deploy by default; continuing needs an explicit confirmation (and the PIN once it
    exists), with an option to install with --ignore-scripts;
  - critical / high: warn and ask before continuing;
  - medium / low: information only.
  - CI / webhook deploys (nobody to confirm): stop on malicious, warn and notify otherwise. Policy per app.
- Each finding shows: package, version, advisory id (GHSA/CVE), severity, fixed version, link.
- On by default, can be turned off globally and per app (privacy: package names and versions are sent to OSV.dev;
  stated clearly in Settings and the docs). One-time notice after upgrading.
- OSV unreachable or no internet: no error, a short note ("dependency check unavailable"), the deploy continues;
  the last downloaded advisories are kept locally and used as a fallback.
- Daily job in the daemon re-checks the live release of every app; new findings send a notification and show a badge
  on the app in the dashboard and the Hub.
- Allowlist per app: ignore a finding with a reason and an expiry date.
- Same view in the dashboard, the Hub and the deploy log.

### Server security (part of 1.6.0)

Simple first: buttons that fix real problems; the raw rule editor stays under "Advanced".

- Run deployed apps as a normal user instead of root.
- "Lock down my server": keep SSH, 80 and 443 open (Easy DevOps knows the ports), close the rest.
- Exposed-port check: "app `api` listens on 3000 on every interface although nginx proxies it; close it?"
- SSH protection: show failed login attempts (count, top IPs; one real server had 330 MB of `btmp`), block an IP
  after repeated failures, warn while password login is enabled.
- Cloudflare-only option for 80/443 (uses `core/cloudflare-ips.js`).
- Never lock out SSH: the current SSH port and the operator's IP stay allowed; every change applies with an
  auto-revert timer (60 s) unless confirmed. Account for Docker publishing ports past `ufw`.
- Linux (`ufw`/nftables) and Windows (Windows Firewall); its own permission in the Hub.

### Databases (1.7.0)

- PostgreSQL and MySQL. Not installed: offer to install them. Installed: manage them.
- On Linux, prefer local socket/peer authentication (`sudo -u postgres`, MySQL `auth_socket`) so no superuser
  password is stored; ask for a password only when that is not available, and store it encrypted like other
  secrets.
- Per app: "create a database for this app" creates a database and its own user and writes `DATABASE_URL` into
  the app's environment.
- Size per database, backups (to object storage once it exists). Not a full phpMyAdmin.
- This replaces the "PostgreSQL management" item under "Runtimes and data".

### 2.0 — code reorganisation (after the features above and the security audit)

Incremental, one area per release with its tests, never a single rewrite.

1. Group `src/core`'s flat files by feature (`nginx/`, `ssl/`, `hub/`, `domains/`), each with one public entry.
2. A `ServiceManager` interface with `WindowsService`, `Systemd` and `PersonalMode` implementations (today
   `service/index.js` alone has ~38 platform branches; the 1.4.x service bugs came from there).
3. One platform adapter; `shell` and `fs` injected so tests can replace them.
4. Remove the classic EJS dashboard (`src/dashboard/views`, `public/js/app.js`); the React UI stays. This is the
   breaking change that makes it 2.0.
5. TypeScript gradually, starting with `checkJs`.
Classes for things with state and a lifecycle (daemon, Hub agent, locks, service managers); plain functions for
utilities.

### Object storage and optional Docker (last)

- Easy DevOps manages **any S3-compatible storage** (an existing server, AWS S3, Cloudflare R2): buckets, keys,
  size, and "a bucket for this app" with the keys written into the app's environment. Our own UI, so no external
  console is needed.
- Suggested install when none exists: decide after testing SeaweedFS and RustFS on real Windows and Linux
  servers. MinIO Community Edition is not suggested (no binaries since 2025-10, archived in 2026; releases before
  2025-04-03 have CVE-2025-31489).
- Distribution across several servers comes after single-server support.
- Docker stays optional, only for those who need it, with a requirements check first (ports 80/443 shared with
  nginx).

## Later phases (in this order)

### DNS and notifications

- Cloudflare integration with an API token: create DNS records, handle the HTTPS exception during issuance, and renew wildcards unattended through DNS-01. This merges the old "DNS-provider APIs (Cloudflare first)" item from Phase 3.
- Hub notifications: server down/up, deploy failed, certificate expiring, disk almost full.

### Phase 6 — Hub Teams (after the per-server action log) · IN PROGRESS (2026-11-26)

Hub only. The server-side package never learns about teams; its own permission tree stays the real gate and the Hub can only narrow it.

Agreed:

- Anyone can create an account. An account **owns its servers** and adds the people it wants.
- Roles and overrides (`docs-rev/teams-roles-contract.md`) replace the fixed role table: the Owner, plus Discord-style
  roles — **@everyone** (implicit for every member), the built-in **Admin**, **Member** and **Viewer**, and any number
  of custom roles (name, colour, position, keys). A member holds any number of roles and their keys add up; per-server
  and per-app overrides allow or deny keys for a role or one member on top. `roles.manage` / `members.manage` may be
  granted, and then the holder works only below their own highest role.
- Members are invited by email or username and must already have a Hub account: invitations by email to existing accounts, accepted in the Hub, 24 h expiry.
- **The Owner sets what each person may do, permission by permission** — the same list the server shows (nginx, domains, SSL, deployments…), narrowed per person.
- **Per-app access:** a person can be added to specific apps, with specific actions on each — and whether they may **create** an app at all (connect a repository and deploy it).
- **Admin** may add and change secrets (environment variables, tokens). **Member** may not delete anything; a Member is limited to the light operations the Owner allows, such as start, stop and deploy.
- The model to follow is Coolify's: a team owns resources, members hold a role, and access can be narrowed per resource.

**Agreed** (2026-11-15) — this table is now the built-in role defaults, not a ladder:

| | Viewer | Member | Admin | Owner |
|---|---|---|---|---|
| See servers, apps, status | ✓ | ✓ | ✓ | ✓ |
| Deploy, roll back, start/stop | — | if granted | ✓ | ✓ |
| Read deployment logs | if granted | if granted | ✓ | ✓ |
| Create / edit apps | — | if granted | ✓ | ✓ |
| Environment variables, deploy tokens | — | — | ✓ | ✓ |
| Delete an app, a domain, a certificate | — | — | ✓ | ✓ |
| Add and remove people, set their permissions | — | — | — | ✓ |
| Remove a server, rotate its secret | — | — | — | ✓ |

The built-in role keys behind it: **@everyone** `server.view`, `app.view`; **Viewer** none; **Member**
`deploy.run`, `deploy.rollback`, `deploy.logs`, `process.start`, `process.stop`, `process.restart`; **Admin**
`administrator` (every key except the Owner-only actions). The rest — deleting the team, transferring ownership,
removing a server, rotating its secret, a CLI pairing link — is the Owner's alone and never a key.

Why it was not built together with the deployment work: a restricted Member must not *receive* what
they may not see. Today the Hub relays a server's live events — nginx configs, logs, the full app list —
to one room that every subscriber of that server joins. Adding roles to the REST checks alone would
produce a Hub that refuses a Member's command while still streaming them every app and every log. The
relay has to be filtered per viewer first, and that is the larger half of the work.

Still to settle:

1. When a new app is created, who can act on it by default — everyone who could deploy before, or only its creator and the Admins? (Proposed: creator + Admins + Owner.)
2. Build on SQLite now and migrate, or move to PostgreSQL first?
3. More than one Owner per server? And what happens to a server when its Owner's account is deleted?

Prerequisites this phase forces, in order:

- [ ] **First: the per-server action log** — who did what, from the dashboard, the Hub or the CLI.
- [ ] Persist the app list per server in the Hub (it is relayed and forgotten today), so permissions have something to attach to while a server is offline.
- [ ] Split `Server.permissions` — it also carries `_platform`, `_sslDir` and `_channels`, and one writer can clobber another.
- [ ] Every REST handler, the browser socket's `subscribe:server` and `dispatchCommand` check ownership by `userId` today. They move to "is a member with this permission on this app".
- [ ] The `deploy:apps` relay must be filtered per viewer once per-app access exists — today everyone subscribed to a server sees all of its apps.
- [ ] PostgreSQL before this ships to more than one Hub instance (already planned).

### Runtimes and data

- Python runtime.
- Docker runtime, with the same steps and UX as the runtime cards (optional; see "Object storage and optional
  Docker").
- ~~PostgreSQL management~~ — moved to "Databases (1.7.0)".
- Self-update by the service (download, verify, swap, restart, roll back), which also enables updating from the Hub; needs its own design for who may trigger it.

### Junior mode

- A guided side panel explaining each live step: what, why, and what can go wrong.
- "What will change" before actions.
- A glossary with "?" tooltips.
- A first-run checklist.
- English and Arabic.
- Dashboard first, then the Hub.
- Progress stages need stable machine-readable ids.

## Phase 7 — Before the Hub is public

Only what is still open:

- [ ] PostgreSQL instead of SQLite. `hub_backend/prisma/schema.prisma` still says `provider = "sqlite"`, and SQLite's single-writer lock rules out more than one Hub instance (`hub_backend/ARCHITECTURE.md`).
- [ ] Session in an httpOnly cookie instead of `localStorage`. Still open: no `Set-Cookie` on login/register, no session cookie accepted by the API, no `hub_frontend` middleware (`HUB_UI_NEEDS.md` §3).
- [ ] Email verification for local accounts, if not done. `hub_backend` has no verification token or `emailVerified` field for password signups; only OAuth identities set `emailVerified: true` (`hub_backend/src/lib/oauth.ts`).
- [ ] Dockerfile / deploy recipe for `hub_backend` and `hub_frontend`. No Dockerfile exists in either repository.
- [ ] Root CI restored and green (Standing debt). Hub backend and frontend already run checks in their deploy workflows.

## Decisions

- **The Hub keeps its own fonts (Inter and JetBrains Mono) on purpose**, so it is recognisable as the Hub rather than a server's dashboard. Tokens, spacing, components and patterns stay shared. (`docs-ui/decisions.md`, 2026-11-19; `docs-rev/fix-report-5.md`.)
- **`docs-ui/` at the workspace root is gitignored local knowledge for agents**, and every UI change updates it in the same change. (`docs-ui/README.md`; `.gitignore`; CLAUDE.md rule 30; root and `hub_frontend` `AGENTS.md`.)
- **Orchestration:** Claude Code orchestrates; OpenCode (DeepSeek V4.1 Flash) implements in parallel; Qoder session `ad305533-e113-4e82-b4ba-d36431a31445` for UI review; HIGH-risk security cores are written by the orchestrator.
- **Release process:** see "Versioning policy — Release process (decision)". Manual `npm-publish.yml`; e2e locally until the root CI is restored; `.tgz` candidate tested on real servers for service-related releases.
- **PM2 (2026-11-26):** only the standard PM2 the user installs (`npm i -g pm2`, the user's default `PM2_HOME`). No Easy DevOps-owned PM2, no PM2 under ProgramData, no migration of existing apps.
- **Object storage (2026-11-26):** any S3-compatible backend; MinIO CE is not suggested; the default suggestion is chosen after real tests.

## Standing debt (root package and CI)

- `process.platform` outside `core/platform.js`: 11 occurrences in 8 files — `core/cert-suggest.js`, `cli/managers/node-manager.js`, `dashboard/socketManager.js` (2), `cli/menus/dashboard.js`, `dashboard/controllers/domainsController.js`, `core/deploy/engine.js` (3), `core/purge.js`, `core/shell.js` (1). That is 10 occurrences in 7 files if `core/shell.js` is excluded too (CLAUDE.md rule 3).
- `child_process` imported outside `core/shell.js`: 4 files — `dashboard/socketManager.js`, `dashboard/controllers/updateController.js`, `core/dashboardProcess.js`, `core/deploy/launcher.js` (CLAUDE.md rule 2).
- Real-machine checks still due: Windows Server mode, systemd, runtime update, purge, `curl | bash`, real PM2 deploys, and a Let's Encrypt staging run.
- Open from 1.4.8 (needs real machines): real icacls output order on a non-English Windows, `register()` on Node 18.19 / 20.6, `systemd-analyze verify` on a real host, PM2 apps returning after a reboot of a Windows Server nobody signs in to.
- **Make the e2e suites pass on a Linux CI runner and restore `ci.yml`** (planned in 1.4.11, with a Windows job). `.github/workflows/ci.yml` is removed from git for now. Its first ubuntu run failed 6 suites that pass locally:
  - `pairing-smoke` and `domain-sync` — `hub_backend` is a separate private repo, not in the checkout.
  - `hub-agent` — the runner has nginx, so a config save the test expects to fail succeeds.
  - `native-service` — Windows-only legacy cleanup checks run on Linux, and a symlink is created before its parent folder exists.
  - `nginx-websocket-cloudflare` — `path.basename` on a simulated Windows path under Linux.
  - `security-hardening` — `stopDashboard` command-line matching; see the 1.4.x patch item.
- An ESLint config for the docs site so its CI can lint (`docs/.github/workflows/ci.yml` builds only today).
- An account whose email equals `DEV_EMAIL` can only sign in with `DEV_PASSWORD` (`hub_backend/src/Service/user.ts`, `verifyCredentials` checks the dev identity before the database).
- Declining the CLI's replace-link prompt still uses up the one-time link (harmless; `docs-rev/fix-report-4.md`, "Accepted limits").

## Later / maybe

- Browser tests (Playwright) for both UIs.