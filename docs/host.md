# Host

The host is the EC2 instance with Ubuntu 24.04 that keeps the sessions: one systemd service runs one tmux server in a sandbox, and a rootless Docker engine runs beside it. The host does not draw the interface, keep the order of the projects or open links; the app on the Mac does that (see [Architecture](architecture.md) and [Interface](interface.md)).

## Processes

```
┌─ EC2 host ───────────────────────────────────────────────────────────────┐
│                                                                          │
│  amazon-ssm-agent  (Run Command, interactive sessions)                   │
│    │ sudo -n runuser -u agent-workspace -- terminal-session.sh MODE      │
│    ▼                                                                     │
│  terminal-session.sh  → workbench-health.py                              │
│    │ tmux -N -S /run/cloud-workbench/tmux.sock                           │
│    ▼                                                                     │
│  ╔═ cloud-workbench.service ═══════════════════════════════════════════╗ │
│  ║ User=agent-workspace  Slice=agent-sessions.slice  sandbox           ║ │
│  ║                                                                     ║ │
│  ║ tmux server  -D -S /run/cloud-workbench/tmux.sock -f /dev/null      ║ │
│  ║   │                                                                 ║ │
│  ║   ▼                                                                 ║ │
│  ║ session workbench   session NAME            session NAME   ...      ║ │
│  ║ bash                bash → claude, codex    bash → docker compose   ║ │
│  ║                                                    │                ║ │
│  ╚════════════════════════════════════════════════════│════════════════╝ │
│            /run/cloud-workbench/docker-api/docker.sock│(read-only bind)  │
│                                                       ▼                  │
│  ┌─ user@2200.service  (with --with-docker; cloud-containers) ─────────┐ │
│  │ docker.service (user unit) → rootlesskit → dockerd                  │ │
│  │ containers in user.slice of the user manager                        │ │
│  │ socket /run/user/2200/docker-api/docker.sock                        │ │
│  └─────────────────────────────────────────────────────────────────────┘ │
└──────────────────────────────────────────────────────────────────────────┘
```

The helper, [`terminal-session.sh`](../host/terminal-session.sh), runs outside the sandbox as `agent-workspace` and talks to the tmux server only through its socket. Every process of a session is a child of the tmux server, so it runs inside the sandbox of `cloud-workbench.service`. [Transport](transport.md) describes how the launcher on the Mac reaches the helper.

## The service and its sandbox

[`units/cloud-workbench.service`](../host/units/cloud-workbench.service) starts the tmux server in the foreground (`-D`) without a configuration file. Its `ExecStartPost`, [`start-workbench.sh`](../host/start-workbench.sh), waits for the socket, sets the server options and creates the first session, `workbench`, in `/srv/development/state/workspaces/workbench`.

| Setting | Value | Effect |
| --- | --- | --- |
| `User`, `Group` | `agent-workspace` (UID 2100) | The tmux server and every session run as this unprivileged user. |
| `Environment` | `HOME=/srv/development/private/homes/workbench`, `CLAUDE_CONFIG_DIR=/srv/development/private/homes/workbench/.claude`, `CODEX_HOME=/srv/development/private/homes/workbench/.codex`, `PEERMESH_HOME=/srv/development/private/peermesh`, `DOCKER_HOST=unix:///run/cloud-workbench/docker-api/docker.sock` (from the Docker drop-in), `DISABLE_AUTOUPDATER=1`, `PATH=/usr/local/bin:/usr/bin:/bin` | The tmux server starts with this environment, and new sessions inherit it. Claude Code, Codex and PeerMesh keep their files in the private home, and `docker` reaches the rootless engine. |
| `ReadWritePaths` | `/srv/development/state/workspaces/workbench`, `/srv/development/private/homes/workbench`, `/srv/development/private/peermesh` | The only persistent paths that a session can write. |
| `ProtectSystem` | `strict` | The rest of the file system is read-only for the service. |
| `ProtectHome` | `yes` | `/home`, `/root` and `/run/user` are inaccessible. The engine socket reaches the service only through `BindReadOnlyPaths`. |
| `NoNewPrivileges` | `yes` | No process can gain privileges. `sudo` and other setuid programs do not work in a session. `CapabilityBoundingSet=` (empty) and `RestrictSUIDSGID=yes` add to this. |
| `Restart` | `no` | systemd does not start the service again after it stops. |
| `KillMode` | `control-group` | When the service stops, systemd stops every process in its cgroup, also processes that detached from their session. |
| `OOMPolicy` | `continue` | When the host runs out of memory, the kernel ends one process. When that process is not the tmux server, the service and the other sessions keep running. When it is the tmux server, the service stops, and every session ends. With the systemd default, `stop`, the kill of any process stops the whole service. |

Other settings of the unit:

| Setting | Value | Effect |
| --- | --- | --- |
| `Requires`, `After` (Docker drop-in) | `user@2200.service`, `cloud-workbench-docker-wait.service` | With `--with-docker`, `cloud-workbench.service.d/docker.conf` starts the user manager of the engine first, waits until the engine's socket exists, and binds the socket's folder read-only into the sandbox. The bind holds the folder, not the file, because the engine makes a new socket file at each start. |
| Resource limits | none | The sessions use the host freely: Linux shares CPU and memory between them, and systemd's default task limit (15% of the kernel's thread limit) applies. `agent-sessions.slice` and `agent.slice` set no limits either. Only the container engine is limited (see [The rootless Docker engine](#the-rootless-docker-engine)). |
| `TemporaryFileSystem` | `/tmp` and `/var/tmp` | Each is a private tmpfs with the kernel's default size. Its contents go when the service stops. |
| `InaccessiblePaths` | `/run/docker.sock`, `/var/run/docker.sock`, `/var/lib/agent-platform` | Sessions cannot reach a root Docker engine or host records, when the host has them. |
| `RuntimeDirectory`, `RuntimeDirectoryMode` | `cloud-workbench`, `0700` | `/run/cloud-workbench` holds the tmux socket and the engine socket. |
| `UMask` | `0077` | Files that sessions create are private to `agent-workspace` by default. |
| `PrivateDevices`, `ProtectControlGroups`, `ProtectKernelTunables`, `ProtectKernelModules` | `yes` | Sessions see no hardware devices and cannot change cgroups, kernel settings or modules. |

The default tmux option `exit-empty` stays on. When the last session ends, the tmux server exits and the service stops. With `Restart=no`, it stays stopped until an administrator starts it:

```sh
systemctl start cloud-workbench.service
```

`start-workbench.sh` then creates the `workbench` session again. The helper never starts a tmux server: it uses `tmux -N`, and it fails with `The workbench service is unavailable. No service was started. Run tokiwa status.` when the socket does not answer.

## The tmux server

| Item | Value |
| --- | --- |
| Socket | `/run/cloud-workbench/tmux.sock` |
| Configuration file | none (`-f /dev/null`) |
| Server options from `start-workbench.sh` | `mouse on`, `set-clipboard on`, `allow-passthrough on`, `history-limit 50000` |
| Global environment | `BROWSER=/opt/agent-platform/rootless/tokiwa-open` |
| Shell of a new session | `/bin/bash --noprofile --rcfile tokiwa-bashrc`: it reads the owner's `~/.bashrc` (for example the `PATH` of the tools in `~/.local/bin`), then the [saved secrets](#secrets), then the [session cache](#session-cache) when the host sets a cache root, then sets `BROWSER` and `PS1=NAME:\W\$ ` |
| Prompt name | The `@tokiwa_name` server option, `tokiwa` when it is not set (`tokiwa name NAME`) |
| Session options | `@tokiwa_project`, `@tokiwa_parent` and `@tokiwa_temp` (see [Sessions and projects](sessions-and-projects.md)) |

`mouse on` passes the wheel and drags to programs that report the mouse. `set-clipboard on` and `allow-passthrough on` pass a program's OSC 52 copy, and the `tokiwa-open` request, to the client on the Mac. `history-limit 50000` keeps up to 50,000 lines of scrollback for each pane that starts after it is set, for `tokiwa search`; a full pane holds a few megabytes. The scrollback ends with its session: Tokiwa stores no copy of what a session prints.

## Files that the host installer installs

[The host installer](../host/install.sh) in `host` copies these files. It runs as root, so each file belongs to `root:root` unless the table names another owner.

| Source file | Installed path | Owner, mode | Purpose |
| --- | --- | --- | --- |
| `start-workbench.sh` | `/opt/agent-platform/rootless/start-workbench.sh` | 0755 | Sets the tmux options and creates the `workbench` session. |
| `terminal-session.sh` | `/opt/agent-platform/rootless/terminal-session.sh` | 0755 | The helper: lists, creates, attaches, reads, renames and ends sessions, and keeps `projects.json`. |
| `tokiwa-open` | `/opt/agent-platform/rootless/tokiwa-open` | 0755 | The `BROWSER` program. Sends a link to the Mac. |
| `tokiwa-bashrc` | `/opt/agent-platform/rootless/tokiwa-bashrc` | 0644 | The startup file of each shell: the owner's `~/.bashrc`, then Tokiwa's prompt and `BROWSER`. |
| `tokiwa-state` | `/usr/local/bin/tokiwa-state` | 0755 | Records the state that an agent's hook reports, for the session list. See [Agent state](#agent-state). |
| `agent-hooks.py` | `/opt/agent-platform/rootless/agent-hooks.py` | 0644 | Adds Tokiwa's state hooks to the Claude Code and Codex settings of the workbench user, or removes them. |
| `tokiwa-run.py` | `/opt/agent-platform/rootless/tokiwa-run.py` | 0644 | The command runner. Run Command starts it as root with `python3 -I`. See [The command list](#the-command-list). |
| `commands.json` | `/etc/tokiwa/commands.json` | 0644 | The owner's command list. The installer copies an empty list (`{"entries": {}}`) only when no file exists, and never replaces it. |
| `tokiwa-input.py` | `/opt/agent-platform/rootless/tokiwa-input.py` | 0644 | Decrypts message text. Run Command starts it as root with `python3 -I`. See [Encrypted input](#encrypted-input). |
| `tokiwa-transfer.py` | `/opt/agent-platform/rootless/tokiwa-transfer.py` | 0644 | Receives or sends the file or directory of a copy, as the session user. See [Copy a file or a directory](#copy-a-file-or-a-directory). |
| `tokiwa-s3-pipe.py` | `/opt/agent-platform/rootless/tokiwa-s3-pipe.py` | 0644 | Moves the bytes of a copy between S3 and `tokiwa-transfer.py`. Run Command starts it as root with `python3 -I`. |
| `input-key.pem` | `/etc/tokiwa/input-key.pem` | 0600 | The private key for message text. The installer makes it with `openssl req -x509 -newkey rsa:3072 -nodes -days 3650` only when the file is absent, so the certificate that the Mac pinned stays valid. |
| `input-cert.pem` | `/etc/tokiwa/input-cert.pem` | 0644 | The certificate of that key. The Mac encrypts message text to it. |
| `tokiwa-attention` | `/usr/local/bin/tokiwa-attention` | 0755 | Marks the session that runs it as waiting for a person, so it shows `needs you` also while a client has it open, and rings the bell. An attach clears the mark; `--clear` removes it from inside. |
| `dockerd-rootless.sh` | `/opt/agent-platform/rootless/dockerd-rootless.sh` | 0755 | Starts `dockerd` inside RootlessKit. |
| `workbench-health.py` | `/opt/agent-platform/rootless/workbench-health.py` | 0644 | Reads host and workbench metrics for `tokiwa health` (see [Health](health.md)). |
| `daemon.json` | `/opt/agent-platform/rootless/daemon.json` | 0644 | The configuration of the rootless engine. |
| `ssm-agent.json` | `/etc/amazon/ssm/amazon-ssm-agent.json` | 0644 | Gives the SSM agent 20 Run Command workers in place of its default of 5. Each `tokiwa` call from the Mac is one Run Command, and `agent wait` keeps its worker for up to 20 seconds, so with 5 workers the calls of a few busy sessions wait in a queue, and a call that waits for more than its polls fails with `The workbench check returned Pending.` The agent applies the file over its defaults. The installer copies it only when no file exists, and never restarts the agent: the new limit applies at the agent's next start. |
| `needrestart.conf` | `/etc/needrestart/conf.d/tokiwa.conf` | 0644 | Stops `needrestart` restarting `cloud-workbench.service`. Ubuntu runs `needrestart` after each package change, also an automatic update, and a restart of the service ends every session. |
| `rootless-metadata.nft` | `/opt/agent-platform/rootless/rootless-metadata.nft` | 0644 | Blocks the instance metadata addresses for the engine user. `/etc/nftables.conf` includes it. |
| `units/cloud-workbench.service` | `/etc/systemd/system/cloud-workbench.service` | 0644 | The service of the tmux server. |
| `units/user-2200.slice` | `/etc/systemd/system/user-2200.slice` | 0644 | The slice of the engine user. It sets no limits. |
| `units/user-manager.conf` | `/etc/systemd/system/user@2200.service.d/cloud-containers.conf` | 0644 | Puts the user manager in `user-2200.slice`, binds it to `nftables.service` and delegates the cgroup controllers. Its limit, `MemoryMax=50%` with no swap, is the engine's one memory limit: the engine and its containers together get at most half of RAM, so untrusted test containers cannot take the sessions' memory. |
| `units/cloud-workbench-docker-wait.service` | `/etc/systemd/system/cloud-workbench-docker-wait.service` | 0644 | Waits up to 60 seconds for the engine's socket. At boot the socket appears a few seconds after the user manager starts, and the bind of a missing socket stops `cloud-workbench.service` from starting. |
| `units/docker.service` | `/srv/development/cache/rootless-home/.config/systemd/user/docker.service` | `cloud-containers`, 0644 | The user unit of the rootless engine. A link in `default.target.wants/` starts it with the user manager. |
| `units/user-containers.conf` | `/srv/development/cache/rootless-home/.config/systemd/user/user.slice.d/tokiwa.conf` | `cloud-containers`, 0644 | The task limit of the engine's containers, `TasksMax=14%`. |

The installer also makes these paths:

| Path | Owner, mode | Contents |
| --- | --- | --- |
| `/srv/development/state/workspaces/workbench` | `agent-workspace`, 0750, ACLs for UID 2200 (`rwx`) and UID 1049575 (`r-x`) | The `workbench/` folder: project files. |
| `/srv/development/private/homes/workbench` | `agent-workspace`, 0700 | The home of the sessions, with `.claude/` and `.codex/` (0700). |
| `/srv/development/state/runner-clones` | root, 0755 | The [runner clones](#runner-clones) that command entries write or check out. |
| `/var/log/tokiwa` | root, 0755 | The [run log](#run-log). |
| `/srv/development/cache/tokiwa-runs` | root, 0755 | The run folders of the command runner, on the cache volume, so the hourly backup leaves them out. |
| `/srv/development/cache/rootless-home` | `cloud-containers`, 0700 | The home of the engine user. |
| `/srv/development/cache/rootless-engine.ext4` | root | A 24 GiB ext4 image. |
| `/srv/development/cache/rootless-engine` | `cloud-containers`, 0700 | The mount point of that image (`loop,nosuid,nodev,noatime`, `nofail` in `/etc/fstab`). |

The folder also holds files that the installer does not copy: `codex-workbench.toml` (a Codex permission profile `tokiwa`), `codex-sandbox.sh`, `units/agent-slice-budget.conf`, the scripts under `compose/`, and the recovery scripts.

## Install the host

[`install.sh`](../host/install.sh) installs the host side on an Ubuntu host with systemd and cgroup v2. Copy the `workstation-parity` folder to the host, then run it as root:

```sh
sudo bash install.sh --dry-run      # print each change and make none
sudo bash install.sh                # the core
sudo bash install.sh --with-docker  # the core and the rootless Docker engine
```

| Part | What it installs |
| --- | --- |
| Core | `tmux`, `python3`, `acl`, `nftables` and `openssl`; the user `agent-workspace` (UID 2100); the folders under `/srv/development`; the helpers and the command runner in `/opt/agent-platform/rootless`; an empty command list when none exists; the run log and run folders; `agent.slice`, `agent-sessions.slice` and `cloud-workbench.service`; the `cloud_workspace` firewall table, which keeps sessions away from the instance metadata service; and, when none exists, an SSM agent configuration with 20 Run Command workers. It enables the service and starts it when it is not running. |
| `--with-docker` | `docker.io`, `docker-buildx`, `docker-compose-v2`, `rootlesskit`, `slirp4netns` and `uidmap`; the user `cloud-containers` (UID 2200) with the subordinate IDs 1048576–1114111; a 24 GiB ext4 image for the engine, mounted at boot; the engine's user unit, slices and drop-ins; the `rootless_workspace` firewall table; and `cloud-workbench.service.d/docker.conf`, which gives sessions the engine's socket. It needs 28 GiB free in `/srv/development/cache`. |

Each step reads the host first and changes only what is missing, so a second run changes nothing. A folder that exists keeps its owner and mode; the installer reports a difference. It stops before any change when the host is not Ubuntu, when systemd does not run, when cgroup v2 is missing, or when `agent-workspace` or `cloud-containers` exists with another UID.

The installer never restarts `cloud-workbench.service`, because a restart ends every session. When the service is running, changed units take effect at its next start, and the installer says so.

For the same reason, the installer never restarts the Docker engine, because a restart stops every container. When the engine's user manager is running, the installer reloads its units, so that changed engine settings take effect at the engine's next start. The installer says so.

After the install, set the instance in `~/.config/tokiwa/host.env` on the Mac; see [Configuration](configuration.md#host-settings). The host needs the AWS Systems Manager agent and an instance role that allows Session Manager; the installer does not set them up. It only sets the agent's number of Run Command workers, as above.

## The rootless Docker engine

The engine runs as `cloud-containers` (UID and GID 2200), with the subordinate IDs 1048576–1114111, under its own user manager `user@2200.service`. Lingering keeps the user manager running without a login.

| Item | Value |
| --- | --- |
| User unit | `docker.service`: `dockerd-rootless.sh --config-file=/opt/agent-platform/rootless/daemon.json` |
| Network | `slirp4netns`, with host loopback disabled |
| Socket | `/run/user/2200/docker-api/docker.sock`. `ExecStartPre` makes the folder, and `ExecStartPost` gives UID 2100 access to the folder and the socket with ACLs. |
| Socket in a session | `/run/cloud-workbench/docker-api/docker.sock` (`DOCKER_HOST`), through a read-only bind of the folder. An engine restart makes a new socket file, and sessions see it without a workbench restart. |
| Containers | In `user.slice` of the user manager, the engine's default parent. Their task limit, 14% of the kernel's thread limit, is lower than the user manager's 15%, so containers that use all of their tasks leave tasks for `dockerd`, `containerd` and the shims in `docker.service`. Each container keeps the limits that its compose file or `docker run` gives. |
| Data root | `/srv/development/cache/rootless-engine/data`, on the 24 GiB image |
| Storage driver, cgroup driver | `overlay2`, `systemd` |
| Logs | `local` driver, 10 MB per file, 3 files |
| Published ports | Bound to `127.0.0.1` unless the port names another address |
| Restart | `Restart=no`, `StartLimitBurst=1` |
| Firewall | `rootless-metadata.nft` rejects traffic from UID 2200 and its subordinate IDs to `169.254.0.0/16` and `fd00:ec2::254` |

The engine cannot read the private homes, and it has no access to the root engine socket. All sessions share this one engine and the `workbench/` folder. A process that runs as root in a container runs as UID 2200 on the host, so it can write a folder of `workbench/` that the container mounts.

### Use Docker and Compose from a session

Compose is the `docker compose` plugin. Run it in a project folder in `workbench/`:

```sh
mkdir -p /srv/development/state/workspaces/workbench/projects/example
cd /srv/development/state/workspaces/workbench/projects/example
docker build -t my-app .
docker compose up -d
docker compose logs -f
docker compose exec app sh
docker compose down
```

A published port binds to `127.0.0.1` on the host. The host needs no inbound port; reach the port from the Mac with Session Manager port forwarding:

```sh
aws ssm start-session --profile PROFILE --region REGION \
  --target INSTANCE_ID \
  --document-name AWS-StartPortForwardingSession \
  --parameters '{"portNumber":["18080"],"localPortNumber":["18080"]}'
```

Named volumes live in the engine data root on the cache volume. The hourly backup does not include them. An application with data to keep needs its own export and restore; [`compose/export.sh`](../host/compose/export.sh) and [`compose/restore.sh`](../host/compose/restore.sh) do this for the three-service fixture in [`compose/compose.json`](../host/compose/compose.json). The scripts in `compose/` are checks of the engine. They are not a Docker API or a list of allowed commands.

The Docker documentation describes the rootless mode: [rootless tips](https://docs.docker.com/engine/security/rootless/tips/) and [rootless troubleshooting](https://docs.docker.com/engine/security/rootless/troubleshoot/).

## BROWSER and tokiwa-open

Programs in a session open a link through `$BROWSER`, which is `/opt/agent-platform/rootless/tokiwa-open`.

```
program in a session
  │ $BROWSER URL
  ▼
tokiwa-open → ESC ] 7717 ; open ; BASE64 BEL → TTY of the pane
  │
  ▼
tmux server (allow-passthrough on) → tmux client → Session Manager
  │
  ▼
app on the Mac → input in that view in the last 5 seconds?
  │ yes                                  no → footer offers open and copy
  ▼
/usr/bin/open URL → default browser
```

| Step | Behaviour |
| --- | --- |
| Check | Only `http://` and `https://` links. Any other link exits with status 2. |
| Request | `ESC ] 7717 ; open ; BASE64 BEL`. Inside tmux, the request goes in a DCS passthrough (`ESC P tmux;` … `ESC \`). |
| Output | `/dev/tty`. When that fails, the pane TTY from `tmux display-message`. With no terminal, exit status 1. |
| On the Mac | The app opens the link when the user typed or clicked in that view in the last 5 seconds and the link has at most 4096 characters. Otherwise the footer names the link and offers open and copy. |

## What a session can write

| Path | Access from a session |
| --- | --- |
| `/srv/development/state/workspaces/workbench` (`workbench/`) | Read and write. Project folders go here. |
| `/srv/development/private/homes/workbench` (`$HOME`) | Read and write: `.claude/`, `.codex/`, `.gitconfig`, `.tokiwa/projects.json` |
| `/srv/development/private/peermesh` | Read and write |
| `/tmp`, `/var/tmp` | Read and write, a private 256M tmpfs each, emptied when the service stops |
| `/run/cloud-workbench` | The tmux socket and the engine socket |
| `/home`, `/root`, `/run/user` | No access |
| `/run/docker.sock`, `/var/run/docker.sock`, `/var/lib/agent-platform` | No access |
| Every other path | Read only |

The state volume holds `workbench/`. The private volume holds the home, with the logins of Claude Code and Codex; the backup leaves it out. Sign in from a session with `claude auth login` or `codex login`.

## Secrets

`tokiwa secret NAME` saves a value, for example an API key, on the host. Each new shell then has it as the environment variable `NAME`, so an agent that starts in a new session can use it. An agent that runs now needs a restart to see it.

```sh
tokiwa secret OPENAI_API_KEY      # paste the key at the hidden prompt, then press Enter
tokiwa secrets                    # the names of the saved secrets, never the values
tokiwa secret --remove OPENAI_API_KEY
```

The prompt runs on the host, in a Session Manager session, so the value goes from your keyboard to the host through that encrypted connection. It is never stored on the Mac, and it never goes through Run Command, which keeps its parameters and output in the AWS account. The host does not print the value, so a Session Manager log of the session would not hold it either. Type the command instead of pasting it, so that the clipboard still holds the value. When a paste holds several lines, the host keeps the first line, reads the rest so that no shell runs it, and says how many lines it dropped.

The values are in `~/.tokiwa/secrets.env` of the workbench user (`/srv/development/private/homes/workbench`), mode 600, one `export NAME='value'` line each. `tokiwa-bashrc` loads the file after `~/.bashrc`, so the newest saved value wins. Every program in a session runs as that user and can read the values; that includes the agents. Names that shells and Tokiwa rely on are refused: `PATH`, `HOME`, `SHELL`, `USER`, `LOGNAME`, `PWD`, `BROWSER`, `PS1`, and names that start with `TOKIWA_` or `TMUX`.

## Session cache

A host can keep the caches and the temporary files of each new session off the backed-up disk. The host owner sets a cache root, a folder on a disk that is not backed up. The helper reads the root from the environment variable `TOKIWA_CACHE_ROOT`, or else from the first line of `/etc/tokiwa/cache-root`. The variable wins when both exist. Without a root, nothing changes: a new shell has none of the variables below.

`tokiwa-bashrc` checks the root after it loads the secrets. The root must be an absolute path of letters, digits and `. _ / -`, an existing folder that the workbench user can write to, on a filesystem with at least 5% of its blocks and 5% of its inodes free (`TOKIWA_CACHE_MIN_FREE`, default `0.05`, read from `df -P` and `df -Pi`). The session name must be a valid session name. When the check passes, the shell gets a folder `ROOT/SESSION` with the subfolders `cache`, `tmp` and `work` (mode 700) and these variables:

| Variable | Value |
| --- | --- |
| `TOKIWA_CACHE` | `ROOT/SESSION` |
| `XDG_CACHE_HOME` | `$TOKIWA_CACHE/cache` |
| `UV_CACHE_DIR`, `PIP_CACHE_DIR`, `npm_config_cache` | `$TOKIWA_CACHE/cache/uv`, `.../pip`, `.../npm` |
| `TMPDIR` | `$TOKIWA_CACHE/tmp` |
| `UV_LINK_MODE` | `copy`, because a link from a cache on another disk fails |

`cache/CACHEDIR.TAG` holds the standard signature, so that backup tools skip the folder. The `tmp` and `work` folders have no tag. `TOKIWA_CACHE_ROOT`, `TOKIWA_CACHE_MIN_FREE` and `TOKIWA_SESSION` are not visible in the session after startup.

When the check fails, the shell exports none of these variables and prints one line, for example `Tokiwa: the session cache is not available (no such folder). Temporary files and caches use the default places.` The reason is `no such folder`, `not writable`, `disk nearly full`, `bad folder name`, `bad session name` or `bad free space setting`. The reason is `not writable` also when the `cache` or `tmp` folder of the session is a link, or a folder that the session user cannot write.

The folder belongs to the name that the session had at creation. A renamed session keeps its shell and its folder. A new session that takes the old name uses the same folder again. Nothing deletes a session folder. A tool that renames a temporary file into the project folder fails when `TMPDIR` is on another filesystem. Such a tool needs its own setting, for example a temp folder inside the project.

## Agent state

The agent in a session reports its state through its own hooks, which call `tokiwa-state STATE [--turn] [--kind question|permission]`. The command records the state, and the time that the state began, on the session, and the session list shows it as `agent` while `claude` or `codex` runs in a pane. A state that an ended agent left behind does not show. The command reads at most 64 KiB of the event from stdin, never blocks and always exits 0.

| State | Claude Code events | Codex events |
| --- | --- | --- |
| `working` | `UserPromptSubmit` (with `--turn`), `PostToolUse`, `PostToolUse` of `AskUserQuestion` (`answered`, for the pending question only), `ElicitationResult`, Notification `quota_auto_resume_fired` | `UserPromptSubmit` (with `--turn`), `PostToolUse` |
| `waiting` | `PreToolUse` of `AskUserQuestion` (`--kind question`), `Elicitation` (`--kind question`), Notification `elicitation_dialog` (`--kind question`), Notification `permission_prompt` and `elicitation_url_dialog` (`--kind permission`) | `PermissionRequest` (`--kind permission`) |
| `idle` | `SessionStart` `startup`, `resume`, `clear` and `fork`, `Stop`, Notification `idle_prompt` | `SessionStart` `startup`, `resume`, `clear` and `fork`, `Stop`, `Interrupt` |
| `limited` | `StopFailure` `rate_limit`, Notification `quota_auto_resume_stale` | none: Codex has no hook for a limit |
| `error` | `StopFailure` with any other error | none |
| `ended` | `SessionEnd` | `SessionEnd` |
| `note` | `PreToolUse` | `PreToolUse` |

`note` records the last tool call, and changes only `idle`, to `working`: a turn that a message from another session starts fires no prompt hook, so the first tool call of that turn proves it. Until that call, such a turn shows `idle`. `ended` removes the state. `answered` records `working` and removes the pending item only when the `tool_use_id` of the event is the pending `id`, whoever chose the answer; an answer of another question changes neither. It is the synchronous hook, so the question closes before the agent goes on; the async hooks that also record `working` can come later. Claude Code also sends Notification `permission_prompt` for the dialog of an `AskUserQuestion` call; when the pending item is a question of the last tool call, that notification keeps the question. A `SessionStart` of source `compact` records nothing: both agents send it after a compaction, which can happen in the middle of a turn.

The command also records these options of the tmux session, which later commands read:

| Option | Value |
| --- | --- |
| `@tokiwa_agent` | `STATE:EPOCH`. The time is when the state began. |
| `@tokiwa_agent_turn` | The number of turns. Each event with `--turn` adds one. |
| `@tokiwa_agent_transcript` | The `transcript_path` of the event. A value with a lone UTF-16 surrogate, which has no UTF-8 form, removes the option, and the other options are still recorded. |
| `@tokiwa_agent_session` | The `session_id` of the event. A value with a lone surrogate removes the option, as for the transcript. |
| `@tokiwa_agent_pending` | The question or permission request that waits for a person: base64 of JSON with `id`, `kind`, `summary`, `options`, `tool`, `questions`, `multi_select` and `at`. `working`, `idle` and `ended` remove it, and so do `tokiwa interrupt` and `tokiwa-state answered` for its question. |
| `@tokiwa_agent_last_tool` | The last tool call that a `note` reported: base64 of JSON with `id` (the `tool_use_id` of the event), `tool`, `summary` and `at`. `tokiwa agent answer` requires this `id` to be the pending `id`, so a tool call that starts after a question stops the answer. |
| `@tokiwa_agent_input` | The label of an answer that an agent chose: base64 of JSON with `actor`, `pending_id` and `at`. `tokiwa agent answer` sets it, and `tokiwa-state answered` prints the label for the agent and removes it. |

For a pending item, `id` is the `tool_use_id` of the event, or the first 16 hex characters of the SHA-256 of the event when it has none. `summary` is at most 500 characters: the question text, the message of the notification, or the tool and its command. A URL of the event stays whole at the end of the summary, and the text before it is cut. `options` lists the option labels of a question: at most 20, of at most 200 characters each. An `id` over 128 characters, which `agent answer` cannot name, is replaced by the hash. The encoded value of the item is at most 6144 bytes, and of `@tokiwa_agent_last_tool` at most 3072 bytes: options are dropped from the end, then the summary is cut, until it fits. `agent answer` puts both values into one tmux command, which tmux limits to about 16 KiB. `tool` is the tool of the event, or the name of the hook event when it has no tool (for example `Elicitation`). For `AskUserQuestion`, `questions` is the number of questions and `multi_select` says whether the first allows several choices; both are 0 and false for other items. An elicitation of `url` mode is a `permission`, even when the hook says `--kind question`. A permission notification of Claude Code names the last tool that `note` recorded, because the notification itself holds only a message.

The installer adds these hooks with `agent-hooks.py install` to `~/.claude/settings.json` and `~/.codex/hooks.json` of the workbench user. They come after the hooks that are there already, which stay as they are, and the Claude Code hooks run without holding the agent, except `tokiwa-state answered`, a synchronous hook on `PostToolUse` of `AskUserQuestion` with a timeout of 5 seconds. The Codex hooks have a timeout of 5 seconds, 3 seconds for `SessionEnd` and `Interrupt` (the most that Codex allows for those two), and no `async` (see [The label of an answer](agents.md#the-label-of-an-answer)). Codex runs a new or changed hook only after a person trusts it: start a Codex session and accept Tokiwa's hooks once, then restart that session, because its start was not recorded. Codex runs its hooks only after the first prompt of a session, so a Codex session that has had no prompt reports no state. `agent-hooks.py remove` takes them out again.

What the states cannot tell:

- Claude Code reports a permission prompt about six seconds after it appears.
- Claude Code reports no event when Esc stops a turn. `tokiwa interrupt` sets `idle` itself and removes the pending item; after an Esc that you type, the state changes at the next turn or after a minute of no input.
- Whether a usage limit of a Claude plan arrives as `rate_limit` is not documented.

### Layers and read modes

Tokiwa has two layers. The core layer is sessions, their lifecycle, status and the driver. The agent layer is what depends on Claude Code or Codex: the hooks and their options above, and the screen check. Core never calls the agent layer. Options of the agent layer start with `@tokiwa_agent`; `@tokiwa_driver` and `@tokiwa_project` belong to core. In `terminal-session.sh`, one Python library serves the core modes, and a second library, in a section marked as the agent layer, serves the agent modes.

| Mode | Layer | Prints |
| --- | --- | --- |
| `state NAME IDENTITY` | Core | The facts of a session: `name`, `identity`, `session`, `program`, `clients`, `writable_clients`, `driver`, `sampled_at`. It reads no screen. |
| `agent-state NAME IDENTITY` | Agent | The same, and `agent`, `agent_at`, `turn`, `pending` and `dialog` |
| `agent-wait NAME IDENTITY AFTER_TURN` | Agent | The `agent-state` object with a `reason`. It polls every 0.5 seconds for up to `TOKIWA_WAIT_SECONDS` seconds (default 20). |

No mode of this table seals its output or writes to the audit log. The fields and reasons are in [Read a session and its agent](agents.md#read-a-session-and-its-agent). A mode reads the identity, the options and the active pane in one tmux call, so the fields agree. `writable_clients` counts the clients of the session that the identity names, whose `#{client_readonly}` is 0.

The screen check of the agent layer reads the last 15 lines of the active pane with `capture-pane -p -J` and matches the regular expressions of `DIALOG_MARKERS` for the running agent, `claude` or `codex`. Other programs have no markers. The markers are the expected shapes of dialogs, not verified ones: they are checked against live screens in a later step, and `terminal-session.sh` is where to change them when a live screen shows a dialog that they miss.

### End a session

`end NAME IDENTITY` checks the identity and ends the session in one tmux queue, as it always did. `end NAME IDENTITY check-clients` first reads the clients of the session, and refuses with `A client is attached. Nothing was changed. Use --attached-ok to end it anyway.` while any client can type; a client that watches read only does not count. The queue then also checks that `#{session_attached}` is still the number that was read, so a client that attaches in between stops the end. The launcher sends `check-clients` for `tokiwa end` and no flag for `--attached-ok` or `--end-confirmed`. So `--attached-ok` and `--end-confirmed` end a session with a helper of any version, but `tokiwa end` needs an updated helper: an older helper refuses the extra argument with `Too many arguments.` and ends nothing. The refusal sentences go through a tmux format and `display-message -p`, so they hold no comma and no single quote.

`temp NAME [SOURCE]` creates a temp session: `@tokiwa_temp`, no `@tokiwa_project`, and with SOURCE the directory and `@tokiwa_parent` of the source. It first ends each other temp session that has no client and that no client has used for 24 hours (`TOKIWA_TEMP_IDLE_SECONDS`, default 86400). `end-temp NAME IDENTITY` ends a temp session only while no pane shell has a child process and every pane runs only a shell; the identity, the mark and the panes are checked in the same tmux queue as the end. It prints one word: `ended`, `kept` or `gone`. The app sends it when the owner leaves a [temp shell](interface.md#temp-shells). An older helper refuses `temp` and `end-temp` with `Unknown terminal command.`; then `T` fails with that message and a host temp shell stays until `x` ends it.

### Claim and release the driver

The driver of a session is the tmux option `@tokiwa_driver`: the actor that may send input to the session or answer in it. `create` sets it to `TOKIWA_ACTOR` when the caller has a valid actor and the session has no driver yet, in one tmux command, so that a claim made since the session was created is kept. It leaves it empty otherwise. If tmux refuses that command, `create` fails with `The terminal was created, but its driver could not be set. Nothing was typed into it. Refresh the session state.` `claim NAME IDENTITY [replace]` sets it to the caller; `release NAME IDENTITY` clears it. Both refuse without a valid `TOKIWA_ACTOR` (1 to 64 letters, digits, dots, colons, hyphens or underscores, starting with a letter or digit).

`claim` reads the clients of the session first and refuses with `A client is attached. Nothing was changed.` while any client can type. The queue then checks, in one tmux call, that the identity matches, that `#{session_attached}` is still the number of clients that was read, and that the session has no driver or the caller is the driver. With `replace`, the last check passes. A refusal names its cause: `Session identity changed. Nothing was changed.`, `A client is attached. Nothing was changed.` or `Another actor is the driver. Nothing was changed. Use --replace to take it.` `release` refuses with `Only the driver can release. Nothing was changed.` when another actor, or no actor, is the driver. A read-only viewer does not count as a client for `claim`.

## Encrypted input

Message text, for example the command line of `tokiwa create --run`, reaches the host only encrypted to the host input certificate. Run Command keeps its parameters in the account, so a plain line would stay there. The launcher encrypts the text with `openssl smime -encrypt -aes256 -binary -outform DER` and sends it as base64. Run Command starts [`tokiwa-input.py`](../host/tokiwa-input.py) as root. It decrypts with `/etc/tokiwa/input-key.pem` and prints the text on stdout, into a pipe to the helper:

```sh
bash -c 'set -o pipefail; python3 -I /opt/agent-platform/rootless/tokiwa-input.py SEALED | sudo -n runuser -u agent-workspace -- ... terminal-session.sh MODE ARGS'
```

The launcher puts the fixed line `tokiwa-input-v1` before the text, and `tokiwa-input.py` refuses text that does not start with exactly that line. Without the line, a wrong key could pass: when no recipient matches, `openssl smime -decrypt` without `-recip` tries a random key, and about 1 time in 256 it exits 0 with garbage. The program removes the line before it prints the text. It calls `/usr/bin/openssl` by absolute path.

The helper reads the text from stdin, as strict UTF-8, and refuses text that is not. The text is never an argument of a process, a file, a log line or output of Run Command. `create` gives the line to tmux on stdin (`load-buffer -b NAME -`), pastes it with `paste-buffer -d -b NAME`, and deletes the buffer if a step fails, so `ps`, `/proc/*/cmdline` and an audit of `execve` do not show it. Two things can still record it. A `log_input` setting in sudoers on the host records the stdin of the helper, which holds the plain text, so the host must not set it for `agent-workspace`. The line also appears on the screen of the session, as any typed command does. A request says that its text is on stdin, for example `{"run_stdin": true}` in `create`; the helper applies its usual checks to what it reads. A message that cannot be decrypted, with a wrong or missing key or bad base64, exits 1 with `The message could not be decrypted with the host input key. Nothing was sent.`, and the helper then gets no text and refuses. Plain text over `MAX_MESSAGE_BYTES` (16384) is refused with `The message is longer than 16384 bytes. Nothing was sent.`

The limit follows the size limit of a Run Command call. The documentation of `SendCommand` gives 64 KB as the size limit of a document (`MaxDocumentSizeExceeded`, https://docs.aws.amazon.com/systems-manager/latest/APIReference/API_SendCommand.html) and states no other limit for the parameters of `AWS-RunShellScript`. A message of 16384 bytes becomes about 24 KB of base64 with the envelope, 38% of 64 KB, which leaves more than the 20% margin.

The launcher pins the certificate on first use: see [the pin](configuration.md#files). `tokiwa input-cert` prints the certificate that the host shows now, for a comparison with the pin.

Update the host with `host/install.sh` before you update the launcher on the Mac. A host from before encrypted input has no input key. A new launcher then refuses `create --run`, `agent send` and `agent answer --text` with `The host has no input key. Update the host with host/install.sh.` and `Nothing was created.` or `Nothing was sent.`, and creates or sends nothing. It never falls back to plain text.

## Paste an image

`terminal-session.sh paste-image NAME IDENTITY SHA256 SIZE` downloads one image into the `tmp` folder of a session. The launcher runs it after `tokiwa-input.py`, which prints the decrypted URL on stdin as one line with no final newline:

```sh
tokiwa-input.py SEALED | terminal-session.sh paste-image NAME IDENTITY SHA256 SIZE
```

`SHA256` is 64 lowercase hexadecimal digits. `SIZE` is the byte count, from 1 to 10485760 (10 MiB). The URL must start with `https://` and hold no white space. The helper checks that the session still has the given identity, then reads the cache root as [the session cache](#session-cache) does. It makes `ROOT/NAME` and `ROOT/NAME/tmp` (both mode 700) if they are missing. It downloads with `curl -q --globoff --fail --silent --proto =https --max-time 20 --max-filesize SIZE -K -`, which reads the URL from a config on stdin, so the URL is never an argument of a process, into a hidden `.paste-*.part` file in that folder. The part file is removed on every exit. The file gets its final name only when its byte count equals `SIZE` and its `sha256sum` equals `SHA256`.

On success the helper exits 0 and prints one line, `{"path": "ROOT/NAME/tmp/paste-YYYYMMDDTHHMMSSZ-XXXXXXXX.png"}`. The file has mode 600. Nothing deletes it: it follows the rules of the `tmp` folder. On failure the helper exits 1, prints one sentence on stderr and leaves no file:

| Sentence | Cause |
| --- | --- |
| `Use paste-image NAME IDENTITY SHA256 SIZE.` | `SHA256` or `SIZE` is malformed, or `SIZE` is over the limit. |
| `The image URL is not valid. Nothing was pasted.` | The line on stdin is not an `https://` URL. |
| `The selected session no longer exists.` | The session ended before the helper checked it. |
| `Session identity changed. Nothing was pasted.` | The session has another identity. |
| `The session cache folder is not usable. Nothing was pasted.` | There is no cache root, or `ROOT/NAME` or `tmp` is a link, is not a folder or is not writable. |
| `The image could not be downloaded to the host. Nothing was pasted.` | `curl` failed or hit the limit. |
| `The image on the host does not match the image on the Mac. Nothing was pasted.` | The byte count or the hash is wrong. |

## Copy a file or a directory

`tokiwa cp` (see [Local agents](agents.md#copy-a-file-or-a-directory)) moves one file or directory through the bucket of `paste_bucket`. Two programs do the host's part:

- [`tokiwa-s3-pipe.py`](../host/tokiwa-s3-pipe.py) runs as root, with the host role, which reads `inputs/*` and writes `results/*` of that bucket. `get` streams the object `inputs/transfers/<32 hex>` into the stdin of the helper; `put` streams the stdout of the helper into `results/transfers/<32 hex>` and adds the bytes and the SHA-256 to the helper's report. It refuses any other key. Root opens no path that the caller chose. The launcher deletes the object after the copy: the host role cannot delete.
- `terminal-session.sh transfer-in DEST KIND NAME SHA256 SIZE MODE FORCE` and `terminal-session.sh transfer-out SOURCE` run [`tokiwa-transfer.py`](../host/tokiwa-transfer.py) as the session user, which does every path check and every file read and write.

```sh
tokiwa-s3-pipe.py get REGION BUCKET KEY -- terminal-session.sh transfer-in DEST KIND NAME SHA256 SIZE MODE FORCE
tokiwa-s3-pipe.py put REGION BUCKET KEY -- terminal-session.sh transfer-out SOURCE
```

DEST and SOURCE are an absolute path or `SESSION:PATH`, where PATH is relative to the folder of the session's active pane. After every link is followed, the path must be inside the workbench folder or the session cache root. The private volume, with the home folders, the credentials and Tokiwa's state, is outside both, so a copy never reads or writes it.

A received file or directory is written under a temporary name on the target disk, checked by byte count and SHA-256, and then put in place with one rename. A directory travels as a tar stream: the helper unpacks it with the `data` filter of Python's `tarfile`, which refuses absolute names, links that leave the folder and device files and drops setuid, setgid and sticky bits. It also refuses an entry outside NAME or with a `..` part, and a link whose target leaves NAME, for example the `bin/python` link of a virtual environment. No owner, ACL or extended attribute is copied. Files belong to the session user; on the state disk they get the default ACLs of the disk.

A copy holds at most 10 GB and 10,000 entries. The helper refuses a copy that would leave the target disk with less than 20 % free space, the level at which the deploy guard stops. A large directory belongs in the session cache: the hourly backup of the state disk fails above 100,000 files.

An existing target is refused. `FORCE` 1 replaces an existing file with one rename. A directory is never replaced. A link as the destination file is refused: name the file that it points to. A DEST that ends with `/` must be an existing folder. On failure the helper exits 1, prints one sentence and leaves no file. The sentences end with `Nothing was copied.`, for example:

| Sentence | Cause |
| --- | --- |
| `The path is outside the workbench folder and the session cache. Nothing was copied.` | The resolved path is in neither folder. |
| `PATH exists. Use --force to replace it. Nothing was copied.` | The target file exists and `FORCE` is 0. |
| `PATH exists. A directory is never replaced. Nothing was copied.` | The target is a directory, or the copy is one. |
| `The copy on the host does not match the source. Nothing was copied.` | The byte count or the hash is wrong. |
| `The disk of FOLDER would have less than 20 % free space. Nothing was copied.` | The copy would cross the free-space limit. |
| `The directory holds an entry outside NAME. Nothing was copied.` | A tar entry is outside NAME or has a `..` part. |
| `No session named NAME.` | `SESSION:PATH` names no session. |
| `PATH is a link. Name the file that it points to. Nothing was copied.` | DEST is a link. |

Two limits remain. The checks and the writes are separate steps, so a program of the session user that swaps a folder for a link between them can move a write; the helper runs as that same user, so it gains only what the service sandbox of the sessions would otherwise stop. And a call that Run Command ends at its timeout, or a host that stops, can leave a hidden `.tokiwa-cp-*` file or folder in the target folder.

## Audit log

The helper records each control action after it succeeds: `create`, `end`, `end-temp`, `rename`, `project`, `move-project`, `forget-project`, `name`, `interrupt`, `freeze`, `resume`, `claim`, `release`, `send`, `answer`, `relaunch`, `transfer-in` and `transfer-out`. A `transfer-in` line also has `path`, `kind`, `files`, `bytes` and `sha256`; a `transfer-out` line has `source`, `kind` and `files`. Each line of `~/.tokiwa/audit.log` of the workbench user (mode 600) is one JSON object:

```json
{"at": 1794280000, "action": "freeze", "name": "review-a", "identity": "2171359:$33:1794270951", "via": "mcp"}
```

`via` is the interface that asked: `cli` for the `tokiwa` command, `mcp` for the MCP server, `app` for the interface. `actor` is there when the caller set `TOKIWA_ACTOR`, for example an orchestrator that names its own session. A `create` also has `run`, which says whether a command ran in the new session; the log never holds the command. A `claim` with `--replace` has `replaced`, the name of the driver that it took the session from. An `answer` has `pending`, the id of the item that it answered. A refused action is not logged. `tokiwa audit` prints the last 50 lines. The log is a record of what happened and when, not proof of who did it. `via` is what the caller says, so a program with a shell can name any interface, and two agents that use the same interface look the same. A program on the host that runs as the workbench user can also write to the log.

## The command list

The command list names the commands that a local agent may run on the host with `tokiwa run` or `tokiwa_run` (see [Run a listed command](agents.md#run-a-listed-command)). It is `/etc/tokiwa/commands.json`, owned by root, mode 0644: a session can read it and cannot change it. Only the owner edits it, from a root shell (`tokiwa admin`). No tool, no MCP call and no session adds or widens an entry. The installer creates `{"entries": {}}` when the file is absent and never replaces it. The runner reads the list at each call, and a list or an entry that breaks a rule refuses the call with `Nothing was run.`

The runner, [`tokiwa-run.py`](../host/tokiwa-run.py), runs as root through Run Command and is the only place that checks an entry and its values. It never runs free shell text: it passes `argv` as a list to `systemd-run`, so no value is split or given to a shell. It writes each `$` in `argv` as `$$`, so systemd never expands a value. The program runs as `agent-workspace`, in its own unit `tokiwa-run-ID.service` in `agent-sessions.slice`, with the protections of `cloud-workbench.service`: `ProtectSystem=strict`, `NoNewPrivileges=yes`, `ProtectHome=yes`, `PrivateDevices=yes`, `ProtectKernelTunables=yes`, `ProtectKernelModules=yes`, `ProtectControlGroups=yes`, `RestrictSUIDSGID=yes`, an empty `CapabilityBoundingSet` and `UMask=0077`, and a private `/tmp`. Like the sessions, a run has no resource limits of its own. A run gets no Docker engine: the unit hides `/run/docker.sock`, `/var/run/docker.sock` and `/var/lib/agent-platform`, and `ProtectHome` also hides `/run/user`, which holds the socket of the rootless engine.

| Key | Meaning |
| --- | --- |
| `description` | A sentence that `tokiwa commands` shows. |
| `argv` | The program and its arguments, a list of strings. A `{name}` placeholder is replaced by the checked value of the argument of that name, or of the argument that has `as: name`. A placeholder with no argument makes the list invalid. An item cannot hold a literal `{...}` of the placeholder form, so the `{}` of `find -exec {}` makes the list invalid. |
| `args` | An object. Each key is an argument name (`^[a-z][a-z0-9_-]{0,47}$`), and the caller gives each argument exactly once. |
| `cwd` | `fresh`: an empty folder. `worktree`: a detached `git worktree` of a clone at a commit, made before the unit starts and removed when it ends. It needs a `choice` argument with `as: clone` and an argument named `commit`. The runner checks the commit in the clone, never fetches, and refuses an unknown commit. The clone must be a [runner clone](#runner-clones): a normal clone with a `.git` folder, below `/srv/development/state/runner-clones`, with a path of only `A-Za-z0-9._@+/-`. The runner refuses a list whose clone is elsewhere, and a call whose clone has an ancestor that is not safe. git checks the commit and adds and removes the worktree as `agent-workspace`, in a unit with the limits of a run that can write only the clone folder and the run's `tree` folder and cannot reach `/srv/development/private`, and git runs no hook and no file system monitor (`core.hooksPath=/dev/null`, `core.fsmonitor=false`). |
| `home` | `none` (the default): `HOME` is the run's `work` folder, and `/srv/development/private` is hidden from a read by path. `workbench`: `HOME` is the workbench home, with `CLAUDE_CONFIG_DIR` and `CODEX_HOME`, for an entry that needs the model sign-ins. `~/.tokiwa` and the peermesh folder stay hidden in this mode. |
| `secrets` | Names from `~/.tokiwa/secrets.env` that the program gets as environment variables. Default none. |
| `writable` | A list of folders that the run may also write, default none. Each item is an absolute path that the owner writes, or a whole-item placeholder `{name}` that names a `choice` argument (a placeholder of a `pattern` or `path_below` argument makes the list invalid). The caller never types a writable path. Every fixed path and every value of a named `choice` must be absolute and normal (no `..`, no repeated or trailing `/`), hold only the characters `A-Za-z0-9._@+/-`, and be below `/srv/development/state/runner-clones` but not that folder itself. At each call the runner resolves each path and refuses the call with one text, `The writable folder of ENTRY is not a runner clone.`, unless the result is a [runner clone](#runner-clones). The text is the same when a path is missing, so a refusal does not tell whether a path exists. The unit gets one `ReadWritePaths` item for each resolved path. The git units do not. `InaccessiblePaths` still win and file permissions still apply. |
| `timeout_seconds` | From 1 to 86400. The unit stops at this time and the run is `timed-out`. |
| `output_bytes` | From 1 to 10,000,000. The runner keeps the first part of the output and marks `truncated`. |

The kinds of argument:

| Kind | Value | Check |
| --- | --- | --- |
| `pattern` | A string | The whole value matches an anchored regular expression (it starts with `^` and ends with `$`). The pattern alone decides whether a value may start with `-`: write it so that it cannot, so that a value never becomes an option of the program. |
| `choice` | A public name | A map from a public name to a value. The caller gives the name and never a path. `tokiwa commands` lists the names and not the values. |
| `path_below` | A path, relative to the fixed root | After the runner joins the value to the root and resolves it, the path must stay below the root and exist. A `..` or a link that leaves the root is refused with the same message whether the path outside exists or not, so a caller cannot learn which host paths exist. |

`PATH` is `/usr/local/bin:/usr/bin:/bin`, and no variable from the caller reaches the unit. The runner reads `secrets.env` without following links, and requires a regular file owned by the workbench user. It writes the named values to a root-only file (`/srv/development/cache/tokiwa-runs/ID.env`, mode 0600) that the unit loads as its `EnvironmentFile`, and never through `--setenv`, because `systemctl show` prints a unit's `Environment` to every user. It refuses a secret name that a loader, a library or a shell relies on: names that start with `LD_`, `MALLOC_`, `OPENSSL_`, `PYTHON`, `SYSTEMD_`, `TOKIWA_`, `TMUX` or `LISTEN_`, and names such as `PATH`, `HOME`, `SHELL`, `PWD`, `GLIBC_TUNABLES`, `TZ`, `CLAUDE_CONFIG_DIR` and `CODEX_HOME`. The full set is `RESERVED_PREFIXES` and `RESERVED_NAMES` in `tokiwa-run.py`. The unit's root hook that records the end starts with an empty environment (`env -i`) and reads the result from systemd, but the loader of `/usr/bin/env` still reads the unit's environment, so these names stay refused.

A run folder `/srv/development/cache/tokiwa-runs/ID/` is owned by root, mode 0755, and holds `call.json`, `output` (root, mode 0600) and `end.json`. Only `ID/tree` and `ID/tree/work` belong to `agent-workspace` (mode 0700): the program runs in `ID/tree/work`, the run's `work` folder. At the end of a `cwd: worktree` run, git removes the worktree with its `work` folder, and root then removes `ID/tree` only when it is empty, because a link in a folder that `agent-workspace` controls can point outside it. The runner deletes run folders older than 14 days at the start of each call. A start has one 12-second deadline.

A run executes as `agent-workspace`, the same user as the sessions. So it can reach the model sign-ins and the saved secrets through the processes of the sessions, for example through `/proc`, also with `home: none`: that mode hides `/srv/development/private` only from a read by path. List only commands that you would run in a session yourself. The `home` and `secrets` keys limit what the environment hands to the program and which private paths it can reach by name; they do not make it a sandbox against code that the entry runs. Run Command history keeps the entry name and each argument value in plain base64: use `pattern` and `choice` for ordinary values, and name a secret in `secrets`, never in an argument.

An example entry, with neutral names. It runs the review script of one clone for a pull request at a commit:

```json
{
  "entries": {
    "review-pr": {
      "description": "Run the review script of one repository for a pull request at a commit.",
      "argv": ["{clone}/scripts/review.sh", "--pr", "{pr}", "--commit", "{commit}"],
      "args": {
        "repo":   {"choice": {"repo-a": "/srv/development/state/runner-clones/repo-a"}, "as": "clone"},
        "pr":     {"pattern": "^[1-9][0-9]{0,6}$"},
        "commit": {"pattern": "^[0-9a-f]{7,40}$"}
      },
      "cwd": "worktree",
      "home": "none",
      "secrets": [],
      "timeout_seconds": 1800,
      "output_bytes": 200000
    }
  }
}
```

An agent then runs `tokiwa run review-pr repo=repo-a pr=42 commit=1a2b3c4`. Here the unit starts in a worktree of `repo-a` at the commit, and `{clone}` is the path behind `repo-a`. With `cwd: fresh`, an entry has an empty folder instead.

An entry that updates one clone names it in `writable`. This entry pulls one clone:

```json
{
  "entries": {
    "pull-repo": {
      "description": "Pull one clone.",
      "argv": ["/usr/bin/git", "-C", "{clone}", "pull", "--ff-only"],
      "args": {
        "repo": {"choice": {"repo-a": "/srv/development/state/runner-clones/repo-a"}, "as": "clone"}
      },
      "cwd": "fresh",
      "home": "workbench",
      "writable": ["{clone}"],
      "timeout_seconds": 300,
      "output_bytes": 100000
    }
  }
}
```

A fetch or a pull needs `home: workbench`, because the Git credentials are in the workbench home. The git hooks of that clone run inside the run's sandbox, as `agent-workspace`, and the run can write the folders of `writable` and nothing else outside its own folder and the workbench home.

To edit the list, open `tokiwa admin`, edit the file and save it. The next call reads the new list. Check it with `tokiwa commands`: an invalid list refuses with the reason. Then reconnect a local agent with `tokiwa mcp --allow commands`.

### Runner clones

A runner clone is a clone below `/srv/development/state/runner-clones`. Only root can change that folder (root, 0755), so a session can read a runner clone and cannot replace it or any folder above it. The clone folder itself belongs to `agent-workspace`, so a run can write inside it. A `writable` item and the clone of a `cwd: worktree` entry use only runner clones. The reason is that a run unit mounts a writable path after the runner checks it. In a folder that a session can write, the session could swap the clone for a link between the check and the mount. The runner refuses a call when the resolved folder is not a runner clone: when it is a link, or when an ancestor is a link, is not owned by root or can be written by a group or by others. A session cannot write a runner clone, because the session unit makes every path read-only except its own folders (`ProtectSystem=strict`). A run whose entry names the clone in `writable` can write it, and the git units of a `cwd: worktree` entry mount the whole clone folder, not its `.git` entry, which a run could swap for a link.

To add one, open `tokiwa admin` and run:

```bash
git clone URL /srv/development/state/runner-clones/repo-a
chown -R agent-workspace:agent-workspace /srv/development/state/runner-clones/repo-a
```

Then use the path as a `choice` value or as a `writable` item. Keep the path to the characters `A-Za-z0-9._@+/-`.

## Run log

The runner writes `/var/log/tokiwa/run.jsonl` (root, mode 0644), one JSON object for each line. Only the runner writes it. The log never holds output or a secret value. Each call adds a line, and each run that ends adds one more:

```json
{"at": 1794280000, "entry": "review-pr", "args": {"repo": "repo-a", "pr": "42", "commit": "1a2b3c4"}, "via": "mcp", "id": "20261112T183000-7f3a", "state": "running"}
{"at": 1794280060, "id": "20261112T183000-7f3a", "state": "done", "exit": 0}
```

| Line | Fields |
| --- | --- |
| A call | `at`, `entry`, `args`, `via`, `id` and `state` (`running`); `actor` when the caller set one. A refused call has `refused`, with the reason, in place of `id` and `state`. |
| An end | `at`, `id`, `state` (`done`, `failed` or `timed-out`) and `exit` (null when the program did not exit, for example after a signal or the timeout). A run is `done` only when its program exited with status 0. A run that a signal ended is `failed`, also after `systemctl stop`, which systemd counts as a clean stop. A hook of the unit writes the line as root, with the result, the way the program ended and the exit status that `systemctl show` gives, so the exit status is there also for a run that ended after the call returned. |

`via` and `actor` are what the caller says, as in the [audit log](#audit-log). The owner reads the log on the host, from `tokiwa admin`. `tokiwa audit` does not show it.

## Stuck connections

Each connection runs its command under `sudo -n runuser -u agent-workspace`, and that `sudo` ends when the connection ends. A `sudo` that outlives its connection loses its parent, and `init` (PID 1) adopts it. It does no work, but it can spin at full CPU: one used a whole core for six days. The cause is not known yet. Closing a connection in the usual ways (detach, a dropped network, a closed session) does not reproduce it.

`tokiwa health` lists each one in `host.stuck_connections` and as a `Stuck connection` row. The Health view shows it in amber with its PID, its age and its CPU share.

Before you stop one, record where it spins, so that the cause can be found. Run these in `tokiwa admin`, so that the output stays in your terminal. `-s 0` keeps `strace` from printing the data that passes through, which can be terminal text:

```sh
pid=PID
cat /proc/$pid/stack              # the kernel stack
ls -l /proc/$pid/fd               # its terminals and pipes
timeout 5 strace -c -p $pid       # system calls, counted for 5 seconds
timeout 1 strace -s 0 -p $pid 2>&1 | head -20
kill $pid; sleep 5; kill -0 $pid 2>/dev/null && kill -KILL $pid
```

Stopping it affects no session: its program has already ended. The one seen so far ignored `TERM` and stopped with `KILL`.

## The admin route

`tokiwa admin` opens an interactive Session Manager session that runs `sudo -n /bin/bash -l`: a root login shell on the host, outside the service sandbox. It uses the same AWS profile as the other launcher commands, and the launcher adds no other authentication. Use it to start the service after it stopped, read the units, or run the installer again:

```sh
systemctl start cloud-workbench.service
```

## Related

- [Architecture](architecture.md)
- [Transport](transport.md)
- [Sessions and projects](sessions-and-projects.md)
- [Health](health.md)
- [Configuration](configuration.md)
- [Development](development.md)
