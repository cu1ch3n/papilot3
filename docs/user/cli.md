# CLI reference (`papilot`)

The `papilot` command runs and manages Papilot servers, background services, remote access, threads, workflows, and diagnostics. Run `papilot --help` or `papilot <command> --help` for full flags.

See [Install Papilot](./install.md#command-line) for installation (`curl -fsSL https://papilot.ai/install.sh | sh` or `irm https://papilot.ai/install.ps1 | iex`).

## Running and connecting

| Command                            | Description                                                                                                                           |
| ---------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| `papilot [path]` / `papilot start` | Start a foreground server and open the web app (optionally in a project directory).                                                   |
| `papilot serve`                    | Start the server without opening a browser (`--lan`, `--tailscale-serve`, `--host`, `--port`, `--base-dir`).                          |
| `papilot app [path]`               | Open a directory as a project/thread in the running desktop app.                                                                      |
| `papilot up`                       | Interactive setup for remote access (Papilot Connect and/or LAN) plus background service (`--connect`, `--lan`, `--no-lan`, `--yes`). |
| `papilot connect`                  | Manage Papilot Connect (`papilot connect`, `--for <email>`, `request`, `status`, `login`, `logout`, `link`, `unlink`).                |
| `papilot status`                   | Show how other devices can reach this host (`--json`).                                                                                |
| `papilot pair`                     | Generate a one-time pairing URL / QR code (`--tailscale`, `--scope <scope>`).                                                         |

## Background service and updates

| Command                                 | Description                                                                                                                                         |
| --------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| `papilot service`                       | Manage the background service (`install`, `status`, `restart`, `uninstall`, `protect [--undo]`). See [Background service](./background-service.md). |
| `papilot update [version]`              | Update `papilot` and the service (`--channel nightly`, `--allow-downgrade`, `--yes`).                                                               |
| `papilot install` / `papilot uninstall` | Install or remove the `papilot` launcher and background service (keeps `~/.papilot3/userdata`).                                                     |

## Threads, projects, and workflows

| Command            | Description                                                                                                                                                                                                        |
| ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `papilot thread`   | Script threads on the host (`start`, `send`, `show`, `list`; supports `--wait`, `--json`, `--worktree`, `--provider`, `--model`, `--option`). See [Host scripts](./outside-agents.md#host-scripts-papilot-thread). |
| `papilot project`  | Manage projects on the host (e.g. `papilot project add <path> --track <folder>`).                                                                                                                                  |
| `papilot workflow` | Start and steer durable workflows (`start`, `list`, `show`, `resume`, `cancel`, `questions`, `signal`, `withdraw`, `hooks`, `store`). See [Workflows](./workflows.md).                                             |

## Environments, auth, themes, and policy

| Command               | Description                                                                                                                                                                                |
| --------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `papilot environment` | Name this environment on every device (`papilot environment name "Big Box"`, `--reset`), or link peer environments (`link <addr> --pairing-code <code> --access <mode>`, `--from <file>`). |
| `papilot auth`        | Manage pairing codes, sessions, and Papilot Connect device approvals (`pairing create`, `session list/revoke/issue`, `connect-device list/approve/revoke`).                                |
| `papilot theme`       | Manage server-published themes (`set <id>`, `clear`, `show`). See [Appearance](./appearance.md#environment-themes).                                                                        |
| `papilot policy`      | Validate, inspect, and generate MDM/GPO templates for [managed policies](./managed-policy.md) (`check`, `show`, `settings`, `templates`).                                                  |

## Diagnostics and maintenance

| Command                 | Description                                                                                                |
| ----------------------- | ---------------------------------------------------------------------------------------------------------- |
| `papilot doctor`        | Inspect database size and reclaim disk space (`--dry-run`, `--fix`); names a settings file it cannot read. |
| `papilot browser setup` | One-time Linux host setup (AppArmor sandbox profile, libraries, fonts) for the headless preview browser.   |
| `papilot trace summary` | Summarize local server trace latency and errors (`--since 30m`, `--limit 50`).                             |
| `papilot triage`        | Launch Claude Code, Codex, or Antigravity in your terminal with the Papilot triage playbook.               |
| `papilot feedback`      | Send or inspect agent feedback reports (`list [--json]`, `--kind`, `--subject`, `--expected`, `--actual`). |
