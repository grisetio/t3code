# Running T3 Code in the background

## Manage the service

Install the `t3` CLI first ([Command line](./install.md#command-line)), then run these commands on the host machine:

| Task                                    | Command                                                   |
| --------------------------------------- | --------------------------------------------------------- |
| Set up access from other devices        | `t3 up`                                                   |
| Check how other devices reach it        | `t3 status`                                               |
| Install and start (or repair)           | `t3 service install`                                      |
| Check status and log path               | `t3 service status`                                       |
| Update to a newer release               | `t3 update`                                               |
| Restart                                 | `t3 service restart`                                      |
| Stop and remove from startup            | `t3 service uninstall`                                    |
| Remove service, launcher, and downloads | `t3 uninstall` (keeps `~/.t3/userdata` and `service.env`) |

- Pairing codes are never written to logs; run `t3 pair` or `t3 up` on the host to connect a device.
- `t3 update` asks before restarting (pass `--yes` in scripts). Pin a version with `t3 update 0.0.42`, switch tracks with `--channel nightly`, or downgrade with `--allow-downgrade`.

## Use the desktop app on the same computer

Only one server can use a T3 home at a time. If the service is already running when you open the desktop app, choose **Turn off and open**. This turns off **Settings → Environments → Local environment** and leaves the service running.

If your projects don't appear, sign in to T3 Connect, or run `t3 pair` and add the link in **Settings → Environments**. To go back to the app's own server, run `t3 service uninstall`, then turn **Local environment** back on.

## Local network access

See [remote pairing](./remote-access.md#pair-over-a-lan-or-private-network). Linux VMs automatically expose only Tailscale for direct access. Use `t3 up --lan` to enable LAN or `t3 up --no-lan` to stop. On untrusted networks set `T3CODE_HOST=127.0.0.1` in `service.env` to keep traffic inside Connect. It overrides `T3CODE_LAN`.

## Configure the service environment

Add `KEY=VALUE` entries to `service.env` in your T3 home directory (`~/.t3/service.env` by default). Values are literal (quote spaces or `#`; no shell expansion) and survive installs and updates.

```dotenv
T3CODE_PORT=3773
T3CODE_HOST=127.0.0.1
```

- `PATH`, `T3CODE_HOME`, `T3_BOOT_SERVICE_UNIT`, and `T3_SERVICE_LAUNCHER_CONTEXT` cannot be overridden here.
- Run `t3 service restart` after editing (and `chmod 600 ~/.t3/service.env` if it holds secrets).

If an agent is missing, set **Settings → Providers → Command** to its absolute path on the host. After restarting, check `t3 service status` and refresh the provider.

## Keep running after logout

- Linux needs systemd user services and lingering. For memory pressure run `t3 service protect` as your user, review the changes before granting sudo, then restart the service. Reverse with `t3 service protect --undo`.
- On macOS and Windows stay logged in and lock the screen. On macOS, if protected folders fail, grant Full Disk Access to the `t3` path in `~/Library/LaunchAgents/com.t3tools.t3code.service.plist`.

## Let a memory arbiter pause new runs

If another program shares the host's memory between T3 Code and other work, such as local models, it can ask T3 Code to stop starting runs, wait for the active ones to finish, and reopen later. Queued messages and automatic wakes wait, then start when it reopens; immediate starts on an idle thread are refused so callers and Auto routing can pick another machine or retry. The pause survives a restart.

Add these to `service.env`:

```dotenv
T3CODE_ARBITER_TOKEN_FILE=/run/secrets/t3code-arbiter
T3CODE_ARBITER_STATUS_URL=http://127.0.0.1:7777/v1/status
```

- **Token**: The file holds a secret of at least 32 characters that the arbiter also knows. Without one, T3 Code refuses the arbiter's requests. `T3CODE_ARBITER_TOKEN` takes the secret itself, but agents can then read it from their environment.
- **Status address** (optional): Where T3 Code can see that the arbiter is draining this host before it asks for the pause, so load balancing already picks other machines. Use HTTPS, or HTTP on the same machine. The answer needs `state`, `draining`, `accepting_turns`, and `generation`.
- **Requests**: The arbiter sends the token as `Authorization: Bearer …`. `POST /api/arbiter/admission/close` pauses and `POST /api/arbiter/admission/open` reopens, both with a body such as `{"generation": 7}`. `GET /api/arbiter/turns` returns how many runs are active. Raise the generation with every change. Repeating a request is safe, and an outdated one gets a 409.

If the arbiter is stuck or gone, choose **Reopen** under **Settings → Environments → Paused machines**. Every waiting run then starts, even if the other work still holds the memory.

## Troubleshooting

Run `t3 service status` on the host to see the log path and health checks:

| Status                                 | Fix                                                                                                                                             |
| -------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| `linger-disabled`                      | Run `sudo loginctl enable-linger "$(id -un)"` (or `ssh -t your-server '...'`), then retry setup as your normal user. Never run T3 Code as root. |
| `linger-unavailable`                   | Check `loginctl show-user "$(id -un)" --property=Linger` and verify `systemd-logind`.                                                           |
| `user-manager-unavailable`             | Run `systemctl --user status` in a login session to verify systemd user support.                                                                |
| `service-disabled` / `service-stopped` | Check the log and `systemctl --user status t3code.service`, then run `t3 service install`.                                                      |
| `restart-pending`                      | Run `t3 service restart` to switch to the newly installed version.                                                                              |

For T3 Connect issues, see [T3 Connect troubleshooting](./t3-connect-troubleshooting.md).

## Reclaim database space

**Settings → Labs → Delete old tool calls** permanently removes older tool details and reasoning above 1 GiB, including inactive subagent output after two days and ordinary thread output after 30. Compaction can shorten older calls after two days. Messages remain. Turn this off on each host to stop deletion. Lost details stay lost and long outputs can still be truncated.

Space returns gradually. **Settings → Maintenance → Reclaim** forces compaction and **stops running agents**. Older databases need this once before they shrink automatically.

For manually started servers (or CLI use), stop any hand-started server or desktop app and run:

```sh
t3 doctor          # Interactive repair (auto-stops/restarts a background service)
t3 doctor --dry-run
t3 doctor --fix    # Non-interactive recommended repairs
```

- Needs free disk space of ~2× active data size (in `TMPDIR`/`/var/tmp` and beside the database). Large databases can take over an hour.
- `t3 doctor` optionally offers to remove the legacy pre-0.1.0 `state.sqlite` backup only when all active projects and threads exist in the current database (`--fix` never deletes it automatically).
