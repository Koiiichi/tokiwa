import { test, expect } from "bun:test";
import { mkdtempSync, writeFileSync, chmodSync, existsSync } from "node:fs";
import { tmpdir, homedir } from "node:os";
import { join } from "node:path";
import { createTestRenderer } from "@opentui/core/testing";
import { App } from "./app";
import { BackendClient, type SessionRef } from "./backend";

const pause = (ms = 60) => Bun.sleep(ms);
const ref = (name: string, id: number, extra: Partial<SessionRef> = {}): SessionRef => ({
  name,
  project: "/w",
  cwd: "/w",
  clients: 1,
  identity: `1:$${id}:1`,
  parent: "",
  activity: [],
  managed: true,
  temp: true,
  ...extra,
});

/**
 * An app with a host temp view `temp-1` in the pane and a local shell in the list. `answer` sets
 * what the fake host says to end-temp, and how long it takes.
 */
async function open(sessions: SessionRef[] = [ref("temp-1", 7)]) {
  const calls: string[][] = [];
  let answer: () => Promise<string> = async () => "ended";
  const backend = new BackendClient("/fixture/tokiwa", async (args) => {
    calls.push(args);
    if (args[0] === "--snapshot") return JSON.stringify({ sessions, projects: {} });
    if (args[0] === "end-temp") return answer();
    return "ok";
  });
  const t = await createTestRenderer({ width: 100, height: 30 });
  const app = new App(t.renderer, { spawn: false, backend, healthConfig: "/nonexistent/health.json" });
  app.animate = false;
  app.close = () => app.cleanup();
  await app.refreshSessions();
  const other = app.startShell("shell-1", false, "/tmp")!;
  const temp = app.startShell("temp-1", true, homedir(), ["/bin/sh", "-c", "exec cat"])!;
  temp.temp = true;
  temp.remote = sessions[0];
  app.active = app.shells.indexOf(temp);
  app.show("shell");
  await t.renderOnce();
  const switchAway = async () => {
    app.openRow(app.sessionRows().find((r) => r.shell === other)!, "keyboard");
    await pause();
  };
  const ends = () => calls.filter((c) => c[0] === "end-temp");
  const finish = async () => {
    const children = app.shells.map((s) => s.child.exited);
    await t.dispose();
    await Promise.all(children);
  };
  return {
    t,
    app,
    temp,
    other,
    calls,
    ends,
    switchAway,
    finish,
    setAnswer: (f: () => Promise<string>) => (answer = f),
    frame: async () => (await t.renderOnce(), t.captureCharFrame()),
  };
}

test("switching away from a host temp shell does not wait and ends it in the background", async () => {
  const p = await open();
  let release = () => {};
  p.setAnswer(() => new Promise((r) => (release = () => r("ended"))));
  try {
    await p.switchAway();
    expect(p.app.shells[p.app.active]).toBe(p.other);
    expect(p.ends()).toEqual([["end-temp", "temp-1", "1:$7:1"]]);
    release();
    await pause();
    expect(await p.frame()).toContain("ended temp-1");
  } finally {
    await p.finish();
  }
});

test("a kept host temp shell stays in temp with the kept notice", async () => {
  const p = await open();
  p.setAnswer(async () => "kept");
  try {
    await p.switchAway();
    await pause();
    expect(p.app.shells).toContain(p.temp);
    expect(await p.frame()).toContain("temp-1 kept · a program runs · x ends");
  } finally {
    await p.finish();
  }
});

test("a failed end keeps the row and names the failure", async () => {
  const p = await open();
  p.setAnswer(async () => {
    throw new Error("The network is down.");
  });
  try {
    await p.switchAway();
    await pause();
    expect(p.app.sessionRows().some((r) => r.name === "temp-1")).toBe(true);
    expect(await p.frame()).toContain("The network is down.");
  } finally {
    await p.finish();
  }
});

test("detach of a host temp shell ends it, and a dropped connection does not", async () => {
  const p = await open();
  try {
    p.temp.detaching = true;
    p.temp.child.kill();
    for (let i = 0; i < 100 && !p.ends().length; i++) await pause(20);
    expect(p.ends()).toEqual([["end-temp", "temp-1", "1:$7:1"]]);
  } finally {
    await p.finish();
  }
  const q = await open();
  try {
    q.temp.child.kill();
    await pause(300);
    expect(q.ends()).toEqual([]);
  } finally {
    await q.finish();
  }
});

test("leaving a host temp shell also ends its temp child", async () => {
  const p = await open([
    ref("temp-1", 7),
    ref("temp-2", 8, { parent: "$7" }),
    ref("plain", 9, { temp: false, parent: "$7" }),
  ]);
  try {
    await p.switchAway();
    await pause();
    expect(p.ends().map((c) => c[1]).sort()).toEqual(["temp-1", "temp-2"]);
  } finally {
    await p.finish();
  }
});

test("a host temp shell that moved to a project is no longer temp", async () => {
  const sessions = [ref("temp-1", 7)];
  const p = await open(sessions);
  try {
    sessions[0] = { ...sessions[0], temp: false, project: "team" };
    await p.app.refreshSessions();
    expect(p.temp.temp).toBe(false);
    await p.switchAway();
    await pause();
    expect(p.ends()).toEqual([]);
  } finally {
    await p.finish();
  }
});

test("quit asks the host to end each host temp shell and does not wait", async () => {
  const p = await open();
  p.setAnswer(() => new Promise(() => {}));
  try {
    const started = Date.now();
    p.app.close();
    expect(Date.now() - started).toBeLessThan(500);
    expect(p.ends()).toEqual([["end-temp", "temp-1", "1:$7:1"]]);
  } finally {
    await p.finish();
  }
});

test("the quit-time end runs in a process that outlives the app's own calls", async () => {
  const dir = mkdtempSync(join(tmpdir(), "tokiwa-temp-quit-"));
  const launcher = join(dir, "tokiwa");
  const done = join(dir, "done");
  writeFileSync(launcher, `#!/bin/sh\nsleep 0.3\necho "$TOKIWA_VIA $@" > ${done}\n`);
  chmodSync(launcher, 0o755);
  const backend = new BackendClient(launcher);
  const started = Date.now();
  backend.endTempAfterQuit(ref("temp-1", 7));
  backend.close();
  expect(Date.now() - started).toBeLessThan(200);
  for (let i = 0; i < 100 && !existsSync(done); i++) await pause(20);
  // The host's audit log names the app as the caller, as for the app's other calls.
  expect(await Bun.file(done).text()).toBe("app end-temp temp-1 1:$7:1\n");
});

test("a host temp session opened from the list is a temp view, and leaving it ends it", async () => {
  const p = await open();
  try {
    // A fresh attach from the list: the view comes from the row, not from T.
    p.temp.temp = undefined;
    p.app.discardView(p.temp);
    p.app.attachRemote = (async () => {}) as any;
    const view = p.app.startShell("temp-1", true, homedir(), ["/bin/sh", "-c", "exec cat"])!;
    view.remote = ref("temp-1", 7);
    await p.app.refreshSessions();
    expect(view.temp).toBe(true);
    p.app.active = p.app.shells.indexOf(view);
    p.app.layoutPanes();
    await p.switchAway();
    await pause();
    expect(p.ends()).toEqual([["end-temp", "temp-1", "1:$7:1"]]);
  } finally {
    await p.finish();
  }
});

test("c on a host temp child pane ends the child", async () => {
  const p = await open([ref("temp-1", 7), ref("temp-2", 8, { parent: "$7" })]);
  try {
    const child = p.app.startShell("temp-2", true, homedir(), ["/bin/sh", "-c", "exec cat"])!;
    child.temp = true;
    child.remote = ref("temp-2", 8, { parent: "$7" });
    p.app.pair = [p.temp, child];
    p.app.active = p.app.shells.indexOf(child);
    p.app.layoutPanes();
    p.app.closeAuxiliary();
    await pause();
    expect(p.ends()).toEqual([["end-temp", "temp-2", "1:$8:1"]]);
  } finally {
    await p.finish();
  }
});

test("reopening a child beside an idle temp parent does not end the parent", async () => {
  const p = await open([ref("temp-1", 7), ref("temp-2", 8, { parent: "$7" })]);
  // The real attach starts a launcher; this one opens a view as it does, and takes the pane when asked.
  p.app.attachRemote = (async (name: string, _id: string, _r: boolean, _w: boolean, _k: unknown, focus = true) => {
    const view = p.app.startShell(name, true, homedir(), ["/bin/sh", "-c", "exec cat"])!;
    view.remote = ref(name, 8, { parent: "$7" });
    view.temp = true;
    if (focus) p.app.active = p.app.shells.indexOf(view);
    p.app.layoutPanes();
    await pause(10);
  }) as any;
  try {
    await p.app.openChildBeside(p.temp);
    await pause();
    expect(p.ends()).toEqual([]);
    expect(p.app.pair?.[0]).toBe(p.temp);
  } finally {
    await p.finish();
  }
});

test("a host temp shell left before its identity arrives ends once it arrives", async () => {
  const p = await open([]);
  let read = 0;
  p.app.backend.tempCommand = async () => ["/bin/sh", "-c", "exec cat"];
  p.app.backend.sessions = async () =>
    ++read < 2 ? [] : [ref("temp-2", 9)];
  try {
    const started = p.app.startTempHost();
    await pause(100);
    await p.switchAway();
    await started;
    await pause();
    expect(p.ends()).toEqual([["end-temp", "temp-2", "1:$9:1"]]);
  } finally {
    await p.finish();
  }
}, 15000);
