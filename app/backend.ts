/** Delegate operational authority to the installed launcher. Never call AWS or tmux here. */
import { homedir } from "node:os";
import { join } from "node:path";
import { spendReading } from "./health-view";
/** The launcher's message when a read fails because the AWS sign-in expired. */
export const SIGN_IN_EXPIRED =
  /AWS authentication failed|AWS login did not complete/;
export interface SessionRef {
  name: string;
  identity: string;
  cwd: string;
  project: string;
  clients: number;
  activity_partial?: boolean;
  /** One entry per pane, with a hash of its screen. The view compares hashes between snapshots. */
  activity?: { pane: string; dead: boolean; command: string; screen: string }[];
  /**
   * True when a window of the session rang the bell while no client viewed that window. A host
   * helper without this field gives false.
   */
  bell?: boolean;
  /**
   * The time, in seconds on the host, that a program in the session ran `tokiwa-attention`, or 0.
   * Unlike the bell, it stays while a client has the session open. An attach clears it.
   */
  attention?: number;
  /** True while `tokiwa freeze` holds the processes of the session; `tokiwa resume` ends it. */
  frozen?: boolean;
  /**
   * The state that the agent in the session last reported through its hooks (tokiwa-state):
   * working, waiting, idle, limited or error, with the time in seconds on the host. Null while no
   * agent runs or none reported.
   */
  agent?: { state: string; at: number } | null;
  /** The tmux session id (for example `$4`) of the session that this one was opened from. */
  parent?: string;
  /** True when Tokiwa made the session. A host helper without this field leaves it out. */
  managed?: boolean;
  /** True for a temp session: it belongs to no project, and the app ends it when the owner leaves it. */
  temp?: boolean;
}
/**
 * A session that a program started for its own work, for example a watcher or a bridge. Tokiwa
 * did not make it and no agent runs in it, so it stays out of the owner's list.
 */
export function isBackground(ref: SessionRef) {
  return (
    ref.managed === false &&
    !ref.activity?.some((a) => /^(claude|codex)$/.test(a.command))
  );
}
/** A project saved on the workstation, so it shows also without sessions. */
export interface SavedProject {
  dir: string;
}
type Part<T> = T | { error: string };
/** Fields that newer host health scripts add. A part that the host cannot read carries its error. */
export interface HostUsage {
  uptime_seconds: number | null;
  workbench: Part<{
    unit: string;
    cpu_used_cores: number;
    cpu_quota_cores: number | null;
    memory_bytes: number;
    memory_max_bytes: number | null;
    tasks: number;
    tasks_max: number | null;
    /** The host's CPUs and memory: the ceiling when the workbench has no quota or limit. Older hosts omit them. */
    host_cores?: number;
    host_memory_bytes?: number;
  }>;
  storage: ({ label: string; path: string } & Part<{
    total_bytes: number;
    used_bytes: number;
    free_bytes: number;
  }>)[];
  network: Part<{
    interface: string;
    rx_bytes: number;
    tx_bytes: number;
    rx_bytes_per_second: number;
    tx_bytes_per_second: number;
  }> | null;
  /** The sudo processes of connections that ended without them; they can spin at full CPU. */
  stuck_connections?: Part<
    { pid: number; cpu_seconds: number; age_seconds: number }[]
  >;
}
export interface HealthSample {
  sampled_at: number;
  metrics: { cpu_percent: number; ram_percent: number };
  rows: string[][];
  errors: string[];
  host?: HostUsage;
}
export type Runner = (args: string[]) => Promise<string>;
/** Check a project name path such as `studio/api`: one to six names of letters, digits, `.`, `_`, `-`. */
export function projectName(value: string) {
  const parts = value.split("/");
  if (
    parts.length > 6 ||
    !parts.every((p) => /^[A-Za-z0-9][A-Za-z0-9_.-]{0,47}$/.test(p))
  )
    throw new Error(
      "Use a project name such as inbox or studio/api: letters, digits, dots, hyphens or underscores.",
    );
  return value;
}
export function sessionName(value: string) {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,47}$/.test(value))
    throw new Error("The session name is invalid.");
  return value;
}
export function healthSample(value: unknown): HealthSample {
  const s = value as HealthSample;
  if (
    !s ||
    !Number.isFinite(s.sampled_at) ||
    !s.metrics ||
    !Array.isArray(s.rows) ||
    s.rows.length > 50 ||
    !Array.isArray(s.errors)
  )
    throw new Error("The health response is invalid.");
  for (const v of [s.metrics.cpu_percent, s.metrics.ram_percent])
    if (typeof v !== "number" || !Number.isFinite(v) || v < 0 || v > 100)
      throw new Error("The health metric is invalid.");
  if (
    !s.rows.every(
      (r) =>
        Array.isArray(r) &&
        r.length === 2 &&
        r.every((v) => typeof v === "string" && v.length < 1000),
    ) ||
    !s.errors.every((v) => typeof v === "string")
  )
    throw new Error("The health rows are invalid.");
  return s;
}
export type LauncherCategory = "auth" | "unreachable" | "credentials";
/** A launcher failure with its cause. `message` keeps the text that callers show. */
// A tick that comes this much later than one second after the last one means that the Mac slept.
const SLEEP_GAP_MS = 15000;
/** The launcher commands that change nothing, so that a call can run again after a sleep. */
const READ_COMMANDS = new Set(["--snapshot", "health", "spend"]);
export class LauncherError extends Error {
  constructor(
    message: string,
    readonly command: string,
    readonly reason: "exit" | "timeout" | "spawn",
    readonly code: number | null,
    readonly stderr: string,
    readonly category?: LauncherCategory,
  ) {
    super(message);
    this.name = "LauncherError";
  }
}
/** Removes the launcher's last line when it names a known failure category. */
export function splitCategory(stderr: string): {
  text: string;
  category?: LauncherCategory;
} {
  const lines = stderr.split("\n");
  let i = lines.length - 1;
  while (i >= 0 && lines[i].trim() === "") i--;
  const m = i >= 0 ? /^tokiwa-error: (auth|unreachable|credentials)$/.exec(lines[i]) : null;
  if (!m) return { text: stderr };
  return {
    text: lines.slice(0, i).join("\n"),
    category: m[1] as LauncherCategory,
  };
}
export class BackendClient {
  private children = new Set<Bun.Subprocess<"ignore", "pipe", "pipe">>();
  close() {
    for (const child of this.children) child.kill();
    this.children.clear();
  }
  /** A copy moves up to 10 GB over the Mac's own link, so it gets more time than any other call. */
  static readonly COPY_TIMEOUT_MS = 3600000;
  constructor(
    readonly launcher = join(process.env.HOME!, ".local/bin/tokiwa"),
    private runner?: Runner,
    private timeoutMs = 90000,
    private copyTimeoutMs = BackendClient.COPY_TIMEOUT_MS,
    private now: () => number = Date.now,
  ) {}
  async call(args: string[]): Promise<string> {
    if (this.runner) return this.runner(args);
    const first = await this.attempt(args, true, 0);
    if (typeof first === "string") return first;
    // A read that the Mac slept through waited on a connection that the sleep ended: read again,
    // with the rest of the limit.
    return (await this.attempt(args, false, first.awake)) as string;
  }
  /**
   * Run the launcher once. The limit counts only the time that the Mac is awake: the timers of
   * Bun run on a clock that also counts sleep, so a limit that started before a sleep would end
   * at once after it. A gap of more than 15 seconds between the one-second ticks is a sleep.
   * When `retry` holds and the command only reads, a sleep stops the call, and the result gives the
   * awake time that the call used. `spent` is the awake time that an earlier attempt used.
   */
  private async attempt(
    args: string[],
    retry: boolean,
    spent: number,
  ): Promise<string | { awake: number }> {
    const command = String(args[0]);
    let p: Bun.Subprocess<"ignore", "pipe", "pipe">;
    try {
      p = Bun.spawn([this.launcher, ...args], {
        // The home folder outlives a reinstall, which replaces the app's own folder.
        cwd: homedir(),
        // TOKIWA_VIA names this caller in the audit log on the host; the MCP server sets mcp.
        env: {
          ...process.env,
          TOKIWA_DASHBOARD: "1",
          TOKIWA_VIA: process.env.TOKIWA_VIA ?? "app",
          // Asks the launcher to end stderr with a tokiwa-error category line.
          TOKIWA_ERROR_CATEGORY: "1",
        },
        stdout: "pipe",
        stderr: "pipe",
      });
    } catch (e) {
      const text = e instanceof Error ? e.message : String(e);
      throw new LauncherError(
        `Launcher ${command} could not start: ${text}`,
        command,
        "spawn",
        null,
        text,
      );
    }
    this.children.add(p);
    let timedOut = false;
    let slept = false;
    const limit = command === "cp" ? this.copyTimeoutMs : this.timeoutMs;
    let awake = spent;
    let last = this.now();
    // Resolves when the call stops for a sleep or its limit, so that no wait outlasts the stop.
    let stop = () => {};
    const stopped = new Promise<void>((resolve) => (stop = resolve));
    const timer = setInterval(() => {
      const now = this.now();
      const gap = now - last;
      last = now;
      if (gap > SLEEP_GAP_MS) {
        if (retry && READ_COMMANDS.has(command)) {
          slept = true;
          p.kill();
          stop();
        }
        return;
      }
      // A wall clock that steps back adds no time.
      awake += Math.max(gap, 0);
      if (awake >= limit) {
        timedOut = true;
        p.kill();
        stop();
      }
    }, 1000);
    try {
      const output = new Response(p.stdout).text();
      const errors = new Response(p.stderr).text();
      // A launcher can leave a child, such as the AWS CLI, that holds the pipes open after it
      // exits or stops: the waits end at a stop too.
      const code = await Promise.race([p.exited, stopped.then(() => null)]);
      const collected =
        slept || timedOut
          ? undefined
          : await Promise.race([Promise.all([output, errors]), stopped.then(() => undefined)]);
      if (slept) return { awake };
      const [out, err] = collected ?? [
        "",
        await Promise.race([errors, Bun.sleep(200).then(() => "")]),
      ];
      if (out.length > 100000)
        throw new Error("The response exceeds the size limit.");
      if (timedOut)
        throw new LauncherError(
          command === "cp" ? "The copy exceeded one hour." : "The launcher exceeded 90 seconds.",
          command,
          "timeout",
          null,
          err,
        );
      if (code !== 0) {
        const { text, category } = splitCategory(err);
        // exitCode and stdout let the MCP server return a wait timeout (exit 3) as a result.
        throw Object.assign(
          new LauncherError(
            `Launcher ${args[0]} exited ${code}: ${text.trim().slice(-600) || out.trim().slice(-600) || "no diagnostic output"}`,
            command,
            "exit",
            code,
            text,
            category,
          ),
          { exitCode: code as number, stdout: out.trim() },
        );
      }
      return out.trim();
    } finally {
      clearInterval(timer);
      this.children.delete(p);
    }
  }
  /** The saved projects of the last snapshot, by name path. */
  projects: Record<string, SavedProject> = {};
  async sessions(): Promise<SessionRef[]> {
    const snapshot = JSON.parse(await this.call(["--snapshot"]));
    const rows = snapshot.sessions;
    const saved = snapshot.projects ?? {};
    if (typeof saved !== "object" || Array.isArray(saved))
      throw new Error("The saved projects are invalid.");
    this.projects = Object.fromEntries(
      Object.entries(saved).filter(
        ([path, p]: [string, any]) =>
          /^[A-Za-z0-9][A-Za-z0-9_.\/-]{0,300}$/.test(path) &&
          typeof p?.dir === "string",
      ),
    ) as Record<string, SavedProject>;
    if (!Array.isArray(rows) || rows.length > 100)
      throw new Error("The session snapshot is invalid.");
    for (const r of rows) {
      sessionName(r.name);
      if (
        !/^\d+:\$\d+:\d+$/.test(r.identity) ||
        typeof r.cwd !== "string" ||
        typeof r.project !== "string" ||
        !Number.isInteger(r.clients)
      )
        throw new Error("The session identity is invalid.");
      r.bell = r.bell === true;
      r.parent = typeof r.parent === "string" ? r.parent : "";
      r.temp = r.temp === true;
    }
    return rows;
  }
  async resolve(name: string, identity?: string) {
    const s = (await this.sessions()).find((s) => s.name === sessionName(name));
    if (!s)
      throw new Error(
        "The session no longer exists. No replacement was created.",
      );
    if (identity && s.identity !== identity)
      throw new Error("The session identity changed. Reconnect was refused.");
    return s;
  }
  attachCommand(ref: SessionRef) {
    return this.sessionCommand("attach", ref);
  }
  /** The same attach, read only: a key press never reaches the program. */
  viewCommand(ref: SessionRef) {
    return this.sessionCommand("view", ref);
  }
  private sessionCommand(mode: string, ref: SessionRef) {
    // The launcher attaches only the session with this identity, in one tmux command.
    if (!/^\d+:\$\d+:\d+$/.test(ref.identity))
      throw new Error("The session identity is invalid.");
    return [this.launcher, mode, sessionName(ref.name), ref.identity];
  }
  async shellCommand(ref: SessionRef, name: string) {
    const current = await this.resolve(ref.name, ref.identity);
    sessionName(name);
    if ((await this.sessions()).some((s) => s.name === name))
      throw new Error(
        "The shell name already exists. No session was attached.",
      );
    return {
      command: [this.launcher, "new", name, "--from", current.name],
      source: current,
    };
  }
  /**
   * The command that starts a temp session on the host and attaches it. With `source`, the session
   * opens in the directory of the source and lists under it.
   */
  async tempCommand(name: string, source?: SessionRef) {
    sessionName(name);
    // The host refuses a name that a session already has. A snapshot read costs a whole Run Command
    // round trip, so only a temp shell from a source reads one, to check the source's identity.
    if (!source) return [this.launcher, "temp", name];
    const rows = await this.sessions();
    if (rows.some((s) => s.name === name))
      throw new Error("The temp shell name already exists. No session was started.");
    if (!rows.some((s) => s.name === source.name && s.identity === source.identity))
      throw new Error("The source session changed. No temp shell was started.");
    return [this.launcher, "temp", name, "--from", sessionName(source.name)];
  }
  /**
   * End a temp session only while it runs only shells. The host checks the identity and the panes in
   * one step, so no snapshot is read first. `kept` means that a program runs or the session is no
   * longer the temp session with that identity; `gone` means that it already ended.
   */
  async endTemp(ref: SessionRef): Promise<"ended" | "kept" | "gone"> {
    const answer = (await this.call(["end-temp", sessionName(ref.name), ref.identity]))
      .trim()
      .split("\n")
      .at(-1);
    if (answer === "ended" || answer === "kept" || answer === "gone") return answer;
    throw new Error("The workstation gave an unexpected answer to the end of a temp shell.");
  }
  /**
   * The same end as `endTemp`, in a process that outlives this app and is not one of its calls, so
   * that quit does not wait for the host and `close` does not stop the request.
   */
  endTempAfterQuit(ref: SessionRef) {
    const args = ["end-temp", sessionName(ref.name), ref.identity];
    if (this.runner) {
      this.runner(args).catch(() => {});
      return;
    }
    Bun.spawn(
      ["/bin/sh", "-c", 'nohup "$0" "$@" >/dev/null 2>&1 &', this.launcher, ...args],
      {
        stdin: "ignore",
        stdout: "ignore",
        stderr: "ignore",
        // As for the other calls of the app, the host's audit log names the app.
        env: { ...process.env, TOKIWA_VIA: process.env.TOKIWA_VIA ?? "app" },
      },
    );
  }
  /** The command that signs in to AWS. It runs in a local view, because it needs a terminal. */
  loginCommand() {
    return [this.launcher, "login"];
  }
  async health() {
    return healthSample(JSON.parse(await this.call(["health"])));
  }
  /** Read the instance inventory for the spend estimate. The launcher makes read-only AWS calls. */
  async spend() {
    return spendReading(JSON.parse(await this.call(["spend"])));
  }
  /** Copy an image file to the session's host; returns its path there. */
  async pasteImage(ref: SessionRef, file: string): Promise<string> {
    const reply = JSON.parse(
      await this.call(["paste-image", ref.name, ref.identity, file]),
    );
    if (typeof reply?.path !== "string" || !/^\/[A-Za-z0-9._/-]+\.png$/.test(reply.path))
      throw new Error("The host returned an invalid path.");
    return reply.path;
  }
  /** Put a session in a project: a name path such as `studio/api`. Its directory stays. */
  async setProject(ref: SessionRef, project: string) {
    await this.resolve(ref.name, ref.identity);
    // An old project label is an absolute directory; the helper checks that it exists.
    const label = project.startsWith("/") ? project : projectName(project);
    return this.call(["project", ref.name, label]);
  }
  /** Start a session in a directory, or in a new folder in the workspaces folder. */
  async create(
    name: string,
    where: { dir: string } | { folder: string },
    project: string,
    subfolder?: string,
  ) {
    sessionName(name);
    // The workstation refuses a name that is taken, so no read of the list comes first.
    const place =
      "dir" in where ? ["--dir", where.dir] : ["--folder", where.folder];
    // An old project label is an absolute directory; the helper checks that it exists.
    const output = await this.call([
      "create",
      name,
      ...place,
      ...(subfolder ? ["--subfolder", subfolder] : []),
      "--project",
      project.startsWith("/") ? project : projectName(project),
    ]);
    // A current helper prints the identity of the new session; an older one prints only its name.
    return /^Created terminal: \S+ (\d+:\$\d+:\d+)$/m.exec(output)?.[1];
  }
  /** Move a project and the projects inside it, for example `api` to `studio/api`. */
  async moveProject(from: string, to: string) {
    return this.call(["move-project", from, projectName(to)]);
  }
  /** Rename a session; the helper renames only the session with this identity. */
  async renameSession(ref: SessionRef, to: string) {
    await this.resolve(ref.name, ref.identity);
    sessionName(to);
    if ((await this.sessions()).some((s) => s.name === to))
      throw new Error("A session with this name exists.");
    return this.call(["rename", ref.name, to, ref.identity]);
  }
  /** Forget a saved project without sessions, and the projects inside it. Its folders stay. */
  async forgetProject(path: string) {
    return this.call(["forget-project", projectName(path)]);
  }
  async end(ref: SessionRef, confirmation: string) {
    if (confirmation !== ref.name)
      throw new Error("Enter the exact session name.");
    // The host checks the identity in the same tmux queue as the end, so no snapshot read goes first.
    return this.call(["--end-confirmed", sessionName(ref.name), ref.identity]);
  }
}
