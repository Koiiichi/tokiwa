import { expect, test } from "bun:test";
import { createTestRenderer } from "@opentui/core/testing";
import { App } from "./app";
import { BackendClient, type SessionRef } from "./backend";

const row = (
  name: string,
  id: number,
  extra: Partial<SessionRef> = {},
): SessionRef => ({
  name,
  project: "/w",
  cwd: "/w",
  clients: 0,
  identity: `1:$${id}:1`,
  parent: "",
  activity: [{ pane: "%1", dead: false, command: "bash", screen: "a" }],
  managed: true,
  ...extra,
});

/** An app over a fake launcher with the given sessions, and every launcher call recorded. */
async function temps(sessions: SessionRef[]) {
  const calls: string[][] = [];
  const backend = new BackendClient("/fixture/tokiwa", async (args) => {
    calls.push(args);
    return args[0] === "--snapshot"
      ? JSON.stringify({ sessions, projects: {} })
      : "ok";
  });
  const t = await createTestRenderer({ width: 120, height: 30 });
  const app = new App(t.renderer, {
    spawn: false,
    backend,
    healthConfig: "/nonexistent/health.json",
  });
  app.animate = false;
  app.attachRemote = async () => {};
  await app.refreshSessions();
  app.focusSessions();
  await t.renderOnce();
  const titles = () =>
    app
      .sessionTree()
      .filter((e) => e.kind === "project")
      .map((e) => (e.kind === "project" ? e.title : ""));
  return { t, app, calls, titles };
}

test("temp rows list in a temp group after local, with host, and make no project", async () => {
  const p = await temps([
    row("temp-1", 1, { temp: true }),
    row("temp-2", 2, { temp: true, parent: "$1" }),
    row("regular", 3),
  ]);
  try {
    // The regular session in /w makes the /w project; the temp rows join no project.
    const tree = p.app.sessionTree();
    const w = tree.findIndex((e) => e.kind === "project" && e.path === "/w");
    const inW = tree
      .slice(w + 1)
      .filter((e, i, all) => !all.slice(0, i + 1).some((x) => x.kind === "project"))
      .map((e) => (e.kind === "session" ? e.item.name : ""));
    expect(inW).toEqual(["regular"]);
    expect(p.titles().at(-1)).toBe("temp");
    const temp = tree.slice(tree.findIndex((e) => e.kind === "project" && e.title === "temp") + 1);
    expect(
      temp.map((e) => (e.kind === "session" ? [e.item.name, e.child] : [])),
    ).toEqual([
      ["temp-1", false],
      ["temp-2", true],
    ]);
    const frame = p.t.captureCharFrame();
    expect(frame).toMatch(/temp-1 +host/);
    expect(frame).toMatch(/└.*temp-2/);
  } finally {
    p.t.renderer.destroy();
  }
});

test("a session named temp-3 that is not temp stays in its project, and the next temp name skips 3", async () => {
  const p = await temps([
    row("temp-1", 1, { temp: true }),
    row("temp-3", 3),
  ]);
  try {
    const tree = p.app.sessionTree();
    const temp = tree.findIndex((e) => e.kind === "project" && e.title === "temp");
    expect(
      tree.slice(temp + 1).map((e) => (e.kind === "session" ? e.item.name : "")),
    ).toEqual(["temp-1"]);
    expect(
      tree.slice(0, temp).some((e) => e.kind === "session" && e.item.name === "temp-3"),
    ).toBe(true);
    expect(p.app.nextTempName()).toBe("temp-2");
  } finally {
    p.t.renderer.destroy();
  }
});

test("t opens a local temp shell named temp-1 in the pane, listed in temp as local", async () => {
  const p = await temps([]);
  try {
    p.t.mockInput.pressKey("t");
    await Bun.sleep(20);
    await p.t.renderOnce();
    const shell = p.app.shells[p.app.active];
    expect(shell.name).toBe("temp-1");
    expect(shell.temp).toBe(true);
    expect(shell.remoteName).toBeUndefined();
    expect(p.titles()).toEqual(["temp"]);
    expect(p.app.rowWord(p.app.sessionRows()[0], "quiet")).toBe("local");
  } finally {
    p.t.renderer.destroy();
  }
});

test("T opens a host temp shell and attaches it once its identity shows", async () => {
  const p = await temps([]);
  let read = 0;
  let started: string[] = [];
  p.app.backend.tempCommand = async (name) => {
    started = [name];
    return ["/bin/sh", "-c", "printf 'bash-5.2$ '; exec /bin/cat"];
  };
  p.app.backend.sessions = async () =>
    ++read < 2 ? [] : [row("temp-1", 7, { temp: true })];
  try {
    await p.app.startTempHost();
    const shell = p.app.shells[p.app.active];
    expect(started).toEqual(["temp-1"]);
    expect(shell.name).toBe("temp-1");
    expect(shell.temp).toBe(true);
    expect(shell.remote?.identity).toBe("1:$7:1");
  } finally {
    p.t.renderer.destroy();
  }
});

test("Shift+t runs the host temp action, and the search lists both temp shells", async () => {
  const p = await temps([]);
  let ran = false;
  p.app.startTempHost = async () => {
    ran = true;
  };
  try {
    p.t.mockInput.pressKey("T", { shift: true });
    await Bun.sleep(20);
    expect(ran).toBe(true);
    const labels = p.app.createActions().map((a) => a.label);
    expect(labels).toContain("Temp shell (local)");
    expect(labels).toContain("Temp shell (host)");
  } finally {
    p.t.renderer.destroy();
  }
});

test("n on a local temp shell opens a temp child listed under it that ends with it", async () => {
  const p = await temps([]);
  try {
    p.app.startTempLocal();
    const source = p.app.shells[p.app.active];
    await p.app.shellHere();
    const child = p.app.shells[p.app.active];
    expect(child.name).toBe("temp-2");
    expect(child.temp).toBe(true);
    expect(child.tempParent).toBe("temp-1");
    const temp = p.app.sessionTree().filter((e) => e.kind === "session");
    expect(temp.map((e) => (e.kind === "session" ? [e.item.name, e.child] : []))).toEqual([
      ["temp-1", false],
      ["temp-2", true],
    ]);
    // Both are idle: another view takes the pane, and the source and its child end.
    const other = p.app.startShell("other", false, "/tmp")!;
    p.app.active = p.app.shells.indexOf(other);
    p.app.layoutPanes();
    await Bun.sleep(60);
    expect(p.app.shells.map((s) => s.name)).toEqual(["other"]);
    expect(source.temp).toBe(true);
  } finally {
    p.t.renderer.destroy();
  }
});

test("n on a host temp shell names the child temp-N and marks its view temp", async () => {
  const p = await temps([]);
  const source = p.app.startShell("temp-1", true, "/tmp", ["/bin/sh", "-c", "exec cat"])!;
  source.temp = true;
  source.remote = row("temp-1", 7, { temp: true });
  p.app.active = p.app.shells.indexOf(source);
  let asked = "";
  let from: string | undefined;
  p.app.backend.shellCommand = async () => {
    throw new Error("Shell here on a temp shell asks for a temp child, not a regular shell.");
  };
  p.app.backend.tempCommand = async (name, source) => {
    asked = name;
    from = source?.name;
    return ["/bin/sh", "-c", "exec cat"];
  };
  p.app.backend.sessions = async () => [
    row("temp-1", 7, { temp: true }),
    row(asked, 8, { temp: true, parent: "$7" }),
  ];
  try {
    await p.app.shellHere();
    const child = p.app.shells[p.app.active];
    expect(asked).toBe("temp-2");
    expect(from).toBe("temp-1");
    expect(child.temp).toBe(true);
    expect(child.remote?.identity).toBe("1:$8:1");
  } finally {
    p.t.renderer.destroy();
  }
});
