<p align="center">
  <img src="src/dashboard/public/img/icon_b.png" alt="Easy DevOps" width="100" />
</p>

# Easy DevOps

[![npm version](https://badge.fury.io/js/easy-devops.svg)](https://www.npmjs.com/package/easy-devops)
[![Node.js](https://img.shields.io/badge/node-%3E%3D18.0.0-brightgreen.svg)](https://nodejs.org/)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](https://opensource.org/licenses/MIT)
[![Docs](https://img.shields.io/badge/docs-easy--devops.devxor.team-orange)](https://easy-devops.devxor.team/docs/overview)
[![Changelog](https://img.shields.io/badge/release_notes-changelog-blue)](https://easy-devops.devxor.team/docs/changelog)

Easy DevOps is a unified CLI and web dashboard for managing **Nginx**, **SSL certificates**, **domains**, **deployments**, **PM2 processes** and **Node.js** on Linux and Windows servers. It also pairs with an Easy DevOps Hub for remote management.

SSL certificates are issued with [`acme-client`](https://www.npmjs.com/package/acme-client) (pure Node.js, Let's Encrypt) — no certbot or external ACME binaries.

> Two CLI commands are available: **`easy-devops`** and its short alias **`ezz`**. Both are the same binary. Full documentation is at [easy-devops.devxor.team/docs](https://easy-devops.devxor.team/docs/overview) and release notes are in the [Changelog](https://easy-devops.devxor.team/docs/changelog).

## Features

- **Interactive CLI and web dashboard** — arrow-key menus, scripted commands with `--json`, and a React dashboard with dark/light themes served from the package (no CDN).
- **Nginx and domains** — start/stop/reload/test, live error and access logs, config backups and restore, reverse-proxy domains with external URL backends, wildcard domains, WebSocket-ready proxying, optional behind-Cloudflare real IP, gzip, rate limiting, security headers and custom timeouts. Reject requests for unknown domains with a catch-all server (`rejectUnknownDomains`, on by default for new installs).
- **SSL certificates** — HTTP-01 and DNS-01 issuance, wildcard certificates (DNS-01), expiry tracking, automatic renewal for HTTP-01 certificates in the background, served-certificate checks, renewal alerts, unmanaged certificate detection and Take over.
- **Deployments** — deploy a git repository to the server: ordered steps (up to five, `install` / `build` / `migrate` / `custom`), Node runtime presets and cluster mode, persistent folders and files, health checks, automatic rollback, releases kept, GitHub Actions deploy hook and Hub deploys.
- **Processes, service and runtime** — list/start/stop/restart PM2 apps, restore PM2 apps after a reboot, install the native background service (systemd, Windows service or Windows Personal launcher), update the pinned Node runtime, repair/recover, update and cleanup.
- **Notifications** — named Discord and Telegram channels assigned per domain per event, with state-aware dispatch and recovery notices.
- **Hub** — pair servers over an outbound connection, grant permissions per action, control processes and deploys, manage SSL/domains, and use Hub teams/roles (see the Hub docs).
- **Windows Server features** — live service account detection (the service may run as `NT AUTHORITY\SYSTEM` even when the WinSW XML names `NT SERVICE\EasyDevOps`), optional operator helper for PM2/npm/git and nginx control, service-managed nginx, nginx owner fix and Startup cleanup, and one command to enable all optional features.

## Requirements

- **Node.js 18+** with npm.
- **Linux** (Debian/Ubuntu/etc.) or **Windows**. macOS is not a supported server platform.
- Optional: **nginx**, **git** (required by the bootstrap installers and deployments), **PM2** (required for deployments and process management; never installed silently), and **nvm** / **nvm-windows** if you want to switch Node versions.
- **Windows Server** mode needs one Administrator/UAC approval when the service is installed or repaired. Updating on Windows Server, installing the optional operator helper (`ezz operator install`), and fixing nginx ownership (`ezz nginx owner-fix`) also need an Administrator PowerShell. You are never asked for a password.
- **Linux nginx control** from the dashboard needs the one-time sudoers rule set up in Settings → Linux Permissions (or the CLI menu); it grants only the five `systemctl` nginx commands. See [Configuration](https://easy-devops.devxor.team/docs/configuration#linux-permissions).

### Windows Server notes

- The WinSW service definition names `NT SERVICE\EasyDevOps`, but Windows may run the service as LocalSystem (`NT AUTHORITY\SYSTEM`). Easy DevOps reads the live service account (its SID) everywhere; `ezz service status` prints `Service account: <live account>` and, when it differs, `configured as <xml account>, running as <live account>`. Nothing changes which account the service runs as.
- The **operator helper** is opt-in (`ezz operator install`; never installed by install, repair, recover or update). It runs as your account with S4U and least privilege and lets the service run allow-listed PM2, npm and git commands, deploy steps (npm scripts and PowerShell/cmd script files inside the release, with a hidden console, NUL stdin, the operator's full environment and the app's environment variables), and relay nginx control. The helper identifies the service without impersonation (daemon PID from `Win32_Service` plus the HMAC handshake) and refuses a stale `pipe-host.ps1`. Since 1.4.17 every action on a deployed app or PM2 process is routed by its owner: an app owned by the recorded operator runs through the connected helper, one owned by the live service identity runs directly, and the refusal for anything else carries the owner, operator and helper state; failed releases keep their own `*.log` files in the deployment history (last 3, size-capped, redacted), and Turbopack/large steps keep a bounded output tail with the 20-minute step timeout. Since 1.4.18 the helper runs every PM2 command with the operator's environment and `PM2_HOME` (the operator's own or `<profile>\.pm2`) and with the operator's own Node instead of the service runtime copy; a `pm2 resurrect` with no dump is a failure, boot restore verifies that all saved apps are online (`boot restore: N of M apps online`, one retry after 30 s, no `pm2 save` at boot), every helper `pm2 save` first keeps `dump.pm2.<timestamp>.bak` (newest 5), and an elevated PM2 daemon is reported with its fix.
- `nginxManagedByService` ("nginx is managed by the service") is **off by default**; `nginxStartWithService` ("Start nginx with the service") is effective on its own in Server mode and since 1.4.18 is turned on **once** at daemon start when nginx is installed and no scheduled task or service starts it (the one-time `nginxBootStartDecision` notice says so; turn it off in Settings → Service and it is never overridden). Each service start logs `nginx: started at boot`, `nginx: not started at boot because …` or `nginx: failed to start at boot: …`. `ezz service status` prints an `After a reboot without sign-in:` block (or `Reboot check: nothing found`) with any warning and its fix. `ezz nginx owner-fix --confirm` moves nginx under the service, `ezz nginx startup-cleanup --confirm` moves old Startup entries to the backup folder, and `ezz server enable-all --confirm` (or `--undo --confirm`) toggles all Windows Server features in independent steps. `--yes` never confirms these actions.
- Since 1.4.19 `ezz service repair`, the post-update step of `ezz update` and `ezz service install` remove ordinary users' inherited write access on the nginx and SSL folders (the current permissions are saved first and restored on failure; 1.4.20 fixes C:\nginx on Windows Server, which 1.4.19 could not read). `ezz nginx secure-dir` checks and `ezz nginx secure-dir --confirm` (Administrator PowerShell) fixes it by hand. See [nginx and SSL folder permissions](https://easy-devops.devxor.team/docs/windows-server#nginx-folder-permissions).
- **Windows Server 1.4.12 – 1.4.14 are not recommended, 1.4.15 still fails PowerShell scripts in deploy steps through the helper, 1.4.16 refuses Hub process actions on helper-deployed apps, 1.4.17 and earlier do not bring PM2 apps back after a reboot without sign-in, and before 1.4.20 ordinary local users could add files to C:\nginx (before 1.4.19, replace nginx.exe); upgrade to 1.4.20 or later.** `ezz update` on Windows can fail with EBUSY when an `ezz --dash` window or another `ezz` process is open; close every ezz/dashboard window, then from an Administrator PowerShell run `cd C:\`, `npm i -g easy-devops@latest`, and `ezz service repair`. See [Known issues on Windows Server](https://easy-devops.devxor.team/docs/windows-server#known-issues-windows-server) and [Sites come back after a reboot without sign-in](https://easy-devops.devxor.team/docs/windows-server#reboot-without-sign-in).

### Linux notes

- Linux, after upgrading to 1.4.20: run `ezz service repair` once so the service knows your PATH (PM2 from nvm or a custom npm prefix comes back after a reboot).

## Installation

### npm (recommended)

If you already have Node.js 18+:

```bash
npm install -g easy-devops && easy-devops
# Short alias also available: ezz
```

### One-line installers

The installers download the reviewed helper files into a private directory, verify each against the SHA-256 pinned in the installer, and run only verified copies. Nothing is fetched from a mutable branch, and a mismatched helper is refused.

#### Linux

```bash
curl -fsSL https://raw.githubusercontent.com/omar00050/Easy-DevOps/main/install.sh -o install.sh && bash install.sh
```

```bash
wget -qO install.sh https://raw.githubusercontent.com/omar00050/Easy-DevOps/main/install.sh && bash install.sh
```

Already have Node.js 18+? Add `--keep-node` to skip Node.js management. `--pm2` installs PM2 when missing; `--no-pm2` leaves it alone. If nvm is required but missing, the installer prints the exact manual commands instead of fetching nvm.

#### Windows (PowerShell)

```powershell
Invoke-WebRequest -Uri "https://raw.githubusercontent.com/omar00050/Easy-DevOps/main/install.ps1" -OutFile "install.ps1"; ./install.ps1
```

Already have Node.js 18+? Add `-KeepNode`. Use `-Pm2` to install PM2 when missing or `-NoPm2` to skip the offer. Automatic nvm-windows installation is disabled because this release has no reviewed executable digest; if Node.js is missing, the installer offers the official LTS package (`winget install --id OpenJS.NodeJS.LTS -e`, after asking) or points you to nodejs.org. `install.bat` wraps the PowerShell installer for CMD and accepts `--pm2` / `--no-pm2`.

Windows Server mode requests UAC approval at the service step only; no password is ever asked for. See [Installation](https://easy-devops.devxor.team/docs/installation) for the complete installer reference.

### From source

```bash
git clone https://github.com/omar00050/Easy-DevOps.git
cd Easy-DevOps
npm install
npm start          # CLI
npm run dashboard  # Web Dashboard
```

## Quick Start

```bash
# Start the interactive CLI
easy-devops
# or the short alias:
ezz
```

1. Run `ezz` (or `easy-devops`) to open the interactive menu; `ezz --help` lists every scripted command and flag.
2. Start the dashboard with `ezz --dash` (or Open Dashboard in the menu) and open `http://127.0.0.1:6443`. The dashboard listens on loopback only; remote access uses a local HTTPS reverse proxy or authenticated tunnel.
3. There is **no default dashboard password**. The first visit shows a setup screen: set a password using the one-time setup code printed in the terminal or service log, or choose no-password mode when it is allowed (direct local request, loopback only). `ezz dashboard setup-code` issues a fresh code if it expires.
4. In Settings set `nginxDir`, `sslDir`, and `acmeEmail` (`acmeEmail` is required before issuing any Let's Encrypt certificate).
5. Add a domain (Domain Manager) and issue SSL, or deploy an app (Deployments → New app), then install the background service with `ezz service install` so monitoring, renewal and notifications keep running without a terminal open.

## CLI essentials

All scripted commands accept `--json` for one JSON document; `ezz --help` is the complete list. Examples (the full reference is [CLI Interface](https://easy-devops.devxor.team/docs/cli) and [Command Reference](https://easy-devops.devxor.team/docs/commands)):

```bash
ezz --dash                                  # run the dashboard in this terminal
ezz service install                         # install the background service
ezz service status                          # service state and live account (Windows Server)
ezz service repair                          # re-pin runtime, refresh helper, repair ACLs
ezz domains list --json
ezz domains edit example.com --overwrite
ezz domains rewrite example.com
ezz ssl list
ezz ssl unmanaged
ezz ssl take-over C:/certbot/live/example.com/fullchain.pem --domain example.com --confirm
ezz ssl issue example.com --yes --allow-stop
ezz ssl renew --all
ezz nginx reject-unknown on --disable-distro-default
ezz nginx owner-fix --confirm
ezz nginx startup-cleanup --confirm
ezz deploy list
ezz deploy logs my-app --lines 100
ezz deploy rollback my-app
ezz processes list
ezz processes boot-restore status
ezz notifications list
ezz notifications test alerts
ezz runtime status
ezz runtime update
ezz hub status
ezz update
ezz cleanup --days 30
ezz daemon                                  # run the background worker in the foreground (debugging)
ezz system-info
```

`--yes` answers ordinary confirmations only. It never confirms stopping nginx (`--allow-stop` with `ssl issue`/`ssl renew`), disabling a distribution default site (`--disable-distro-default` with `nginx reject-unknown on`), replacing a hand-edited nginx config (`--overwrite` with `domains edit`/`domains rewrite`), choosing how to delete a certificate in use (`--in-use=renew|replace|remove-https|refuse` plus `--replacement <certificate>`), or service-affecting actions that require `--confirm` (`nginx owner-fix`, `nginx startup-cleanup`, `nginx conflicts resolve`, `ssl take-over`, `server enable-all [--undo]`).

## Configuration and data

All configuration is stored in a single SQLite database named `easy-devops.sqlite` in a persistent directory, never inside the package:

- Linux: `~/.config/easy-devops/easy-devops.sqlite`
- Windows Personal: `%APPDATA%\easy-devops\easy-devops.sqlite`
- Windows Server: `C:\ProgramData\easy-devops\easy-devops.sqlite`

Key defaults (the full field table, first-run details and API contract are in [Configuration](https://easy-devops.devxor.team/docs/configuration)):

| Setting | Default |
|---------|---------|
| `dashboardPort` / `dashboardBindAddress` | `6443` on `127.0.0.1` (loopback only) |
| `dashboardAuth` | `password`; no default password — first-run setup code chooses it, or `none` on loopback only |
| `nginxDir` | `/etc/nginx` (Linux) / `C:\nginx` (Windows) |
| `sslDir` | `/etc/easy-devops/ssl` (Linux) / `C:\easy-devops\ssl` (Windows) |
| `acmeEmail` | empty — required before issuing certificates |
| `acmeChallengePort` / `sslChallengeMode` | `8089` / `auto` |
| `sslAutoRenew` / `sslAutoRenewDays` | `true` / `7` (1–30 days before expiry) |
| `deployDir` | `<dataDir>/ez_deploys` (changing it never moves existing apps) |
| `deployHook` | disabled; when enabled, port `6445` bound to loopback unless changed |
| `rejectUnknownDomains` | `true` on new installs; existing servers are migrated once to `false` with a notice |
| `nginxManagedByService` / `nginxStartWithService` | `false` / `false` (Windows Server only; 1.4.18 turns "Start nginx with the service" on once in Server mode when nginx is installed and nothing else starts it) |
| `pm2RestoreAfterReboot` | `true` (first daemon start after a reboot only) |

## Deployments and ez.json

A deployment fetches the repository into a new release folder, reads settings, runs the ordered steps, starts the app under PM2, checks its health and keeps the previous release for rollback. `ez.json` is optional; it is looked for at `ez.json`, then `deploy/ez.json`, then `.deploy/ez.json`, and is versioned with the code.

Current format (copied from the [Deployments](https://easy-devops.devxor.team/docs/deployments#ez-json) docs):

```json
{
  "runtime": "node",
  "steps": [
    { "run": "npm ci", "kind": "install" },
    { "run": "npm run build", "kind": "build" },
    { "run": "npx prisma migrate deploy", "kind": "migrate" }
  ],
  "start": "node dist/server.js",
  "port": 3000,
  "health": "/healthz",
  "execMode": "cluster",
  "instances": "max",
  "persist": ["data", "uploads/imgs"],
  "hooks": {
    "pre": "node scripts/check-env.js",
    "post": "node scripts/warm-cache.js"
  }
}
```

- `steps`: up to five ordered `{ run, kind, enabled? }` entries; `kind` is `install`, `build`, `migrate` or `custom` (disabled steps are skipped).
- `start`: one command for the long-running process; `port` is passed as `PORT` and used for the health check; `health` is a path or `{ "path": "/healthz", "timeout": 60 }` (default `/`, 60 s); `hooks.pre` / `hooks.post` are commands before steps and after the release is live.
- `runtime` is `"node"`; `instances` is a whole number from 1 to the CPU count or `"max"`; `execMode` is `"fork"` (default) or `"cluster"` (Node start command run directly, stateless); `persist` lists up to 20 relative folders/files kept across deployments and rollbacks; `envFile: true` (off by default) writes `<release>/.env` from the app's Environment-tab values before the steps, restricted to the app's account and never logged.
- App environment values reach every deploy step (pre/install/build/migrate/custom/post) and the running app on Linux, Windows Personal and Windows Server (through the operator helper as well).
- **Compatibility:** older files that still use top-level `install`, `build` and `migrate` fields are still accepted for compatibility — each is read as a step. If `steps` is also present, `steps` wins and the old fields are ignored with a warning.
- Without `ez.json`, a Node project deploys from `package.json`: lockfile-aware install (`npm ci`, yarn or pnpm detected), the `build` script if present, and the `start` script (or `node <main>`). Values set on the app in the dashboard or Hub override `ez.json`.

## Windows Server optional features

- `ezz operator status` — helper installed/running/version/connection state (`ezz operator logs --lines 100` shows the helper log).
- `ezz operator install --dry-run` — validate and print the task definition without registering anything.
- `ezz operator install` — install and start the helper (opt-in; needs an Administrator PowerShell; never run by install/repair/recover/update).
- `ezz operator restart` / `ezz operator uninstall` — restart or remove the helper task and files.
- `ezz server status` — show all five optional features: operator helper, `nginxManagedByService`, `nginxStartWithService`, nginx owner, nginx Startup entries.
- `ezz server enable-all --confirm` — enable the operator helper, both nginx service settings, the nginx owner fix and Startup cleanup in independent steps; add `--undo` to restore the 1.4.11 state (restores moved Startup entries, hands nginx back, turns settings off and uninstalls the helper).

See [How Easy DevOps runs on Windows Server](https://easy-devops.devxor.team/docs/windows-server), [PM2 on Windows Server](https://easy-devops.devxor.team/docs/pm2-windows-server) and [Troubleshooting](https://easy-devops.devxor.team/docs/troubleshooting).

## Documentation

- [Overview](https://easy-devops.devxor.team/docs/overview) · [Quick Start](https://easy-devops.devxor.team/docs/quickstart) · [Installation](https://easy-devops.devxor.team/docs/installation)
- [CLI Interface](https://easy-devops.devxor.team/docs/cli) · [Command Reference](https://easy-devops.devxor.team/docs/commands)
- [Configuration](https://easy-devops.devxor.team/docs/configuration) · [Platform Support](https://easy-devops.devxor.team/docs/platform)
- [Deployments](https://easy-devops.devxor.team/docs/deployments) · [SSL Manager](https://easy-devops.devxor.team/docs/ssl)
- [How Easy DevOps runs on Windows Server](https://easy-devops.devxor.team/docs/windows-server) · [PM2 on Windows Server](https://easy-devops.devxor.team/docs/pm2-windows-server)
- [Easy DevOps Hub](https://easy-devops.devxor.team/docs/hub) · [Troubleshooting](https://easy-devops.devxor.team/docs/troubleshooting)
- [Dashboard API](https://easy-devops.devxor.team/docs/api) · [Changelog](https://easy-devops.devxor.team/docs/changelog)

## Development

```bash
git clone https://github.com/omar00050/Easy-DevOps.git
cd Easy-DevOps
npm install

npm start          # CLI
npm run dashboard  # dashboard in the foreground
npm run dev        # interactive menu against .dev-data (isolated from your install)
npm test           # e2e suites
```

## Contributing

Contributions are welcome. Fork the repository, create a feature branch, commit your changes, push and open a Pull Request.

## License

MIT — see [LICENSE](LICENSE).

## Author

**Omar Farghaly** — [GitHub @omar00050](https://github.com/omar00050) · [npm abo_farghaly](https://www.npmjs.com/~abo_farghaly)

## Support

Open an issue on [GitHub](https://github.com/omar00050/Easy-DevOps/issues).
