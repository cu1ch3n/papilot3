# Running Papilot in the background

Run Papilot as a background user service on Linux, macOS, or Windows so your host stays reachable without keeping a terminal open.

## Manage the service

Install the `papilot` CLI first ([Command line](./install.md#command-line)), then run these commands on the host machine:

| Task                                    | Command                                                              |
| --------------------------------------- | -------------------------------------------------------------------- |
| Set up access from other devices        | `papilot up`                                                         |
| Check how other devices reach it        | `papilot status`                                                     |
| Install and start (or repair)           | `papilot service install`                                            |
| Check status and log path               | `papilot service status`                                             |
| Update to a newer release               | `papilot update`                                                     |
| Restart                                 | `papilot service restart`                                            |
| Stop and remove from startup            | `papilot service uninstall`                                          |
| Remove service, launcher, and downloads | `papilot uninstall` (keeps `~/.papilot3/userdata` and `service.env`) |

- Pairing codes are never written to logs; run `papilot pair` or `papilot up` on the host to connect a device.
- `papilot update` asks before restarting (pass `--yes` in scripts). Pin a version with `papilot update 0.0.42`, switch tracks with `--channel nightly`, or downgrade with `--allow-downgrade`.

## Local network access

New services bind to localhost only. Run `papilot up --lan` (sets `PAPILOT_LAN=true` in `service.env`) to listen on LAN and Tailscale addresses for direct desktop/mobile connections, or `papilot up --no-lan` to disable it. Anyone on that network can reach the port (gated by pairing). `PAPILOT_HOST` overrides `PAPILOT_LAN`. Hosted `app.papilot.ai` always uses Papilot Connect.

## Configure the service environment

Add `KEY=VALUE` entries to `service.env` in your Papilot home directory (`~/.papilot3/service.env` by default). Values are literal (quote spaces or `#`; no shell expansion) and survive installs and updates.

```dotenv
PAPILOT_PORT=3773
PAPILOT_HOST=127.0.0.1
```

- `PATH`, `PAPILOT_HOME`, `PAPILOT_BOOT_SERVICE_UNIT`, and `PAPILOT_SERVICE_LAUNCHER_CONTEXT` cannot be overridden here.
- Run `papilot service restart` after editing (and `chmod 600 ~/.papilot3/service.env` if it holds secrets).

## Platform support

- **Linux**: Requires systemd user services with lingering enabled so Papilot starts at boot and survives logout.
- **macOS**: Starts at login, stops at logout. Keep the Mac logged in and awake for unattended access. If agents can't read Desktop/Documents/Downloads, grant Full Disk Access to the `papilot` path in `~/Library/LaunchAgents/ai.papilot.desktop.service.plist`.
- **Windows**: Runs windowless via Task Scheduler (`papilot-<domain>-<user>`) while signed in and auto-restarts on exit. Lock the screen instead of signing out for unattended access.

> Note: Signing out of Papilot Connect does not stop or uninstall the background service.

## Keep the server responsive under memory pressure (Linux)

On Linux, agents run at lower priority than the server, but heavy memory use can still trigger the OOM killer. Run as your normal user:

```sh
papilot service protect
```

It previews system changes, asks for confirmation and `sudo`, and optionally protects Tailscale and SSH too. Run `papilot service restart` for OOM-killer protection to take effect, or `papilot service protect --undo` to remove it.

When the host is in trouble, the sidebar (or a pill at the bottom of the thread
list on mobile) says so: **Low on memory** (this can happen before
memory runs out), **Almost out of disk space** (where Papilot keeps its data and
worktrees), or **Machine overloaded** (work waiting for a CPU or for the disk).
A machine that is merely busy shows nothing. With several machines in trouble,
one notice covers them all. On Linux the warning names the agents using the most
memory or CPU, and you can force stop one there to free the machine for the
rest. Their threads also show a warning icon in the thread list.

You can hide the notice until the problem clears, for an hour, or until tomorrow
(on mobile, swipe the pill away to hide it until the problem clears). Hiding
lasts only on that device, and a different problem always shows. A notice hidden
until the problem clears also shows again if the problem comes back later, or if
no device was connected to that machine for a while. The thread warning icons
stay. A machine running an older Papilot
Code can't tell when a problem clears, so there only the timed choices are
offered and a swipe hides the pill for an hour.

## Troubleshooting

Run `papilot service status` on the host to see the log path and health checks:

| Status                                 | Fix                                                                                                                                             |
| -------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| `linger-disabled`                      | Run `sudo loginctl enable-linger "$(id -un)"` (or `ssh -t your-server '...'`), then retry setup as your normal user. Never run Papilot as root. |
| `linger-unavailable`                   | Check `loginctl show-user "$(id -un)" --property=Linger` and verify `systemd-logind`.                                                           |
| `user-manager-unavailable`             | Run `systemctl --user status` in a login session to verify systemd user support.                                                                |
| `service-disabled` / `service-stopped` | Check the log and `systemctl --user status papilot.service`, then run `papilot service install`.                                                |
| `restart-pending`                      | Run `papilot service restart` to switch to the newly installed version.                                                                         |

For Papilot Connect issues, see [Papilot Connect troubleshooting](./t3-connect-troubleshooting.md).

## Reclaim database space

Papilot automatically prunes old internal history while keeping conversations. Older databases that still hold freed space show a **Reclaim** button in **Settings → Maintenance** when at least 1 GiB is reclaimable (pauses the server/agents during repair).

For manually started servers (or CLI use), stop any hand-started server or desktop app and run:

```sh
papilot doctor          # Interactive repair (auto-stops/restarts a background service)
papilot doctor --dry-run
papilot doctor --fix    # Non-interactive recommended repairs
```

- Needs free disk space of ~2× active data size (in `TMPDIR`/`/var/tmp` and beside the database). Large databases can take over an hour.
- `papilot doctor` optionally offers to remove the legacy pre-0.1.0 `state.sqlite` backup only when all active projects and threads exist in the current database (`--fix` never deletes it automatically).
