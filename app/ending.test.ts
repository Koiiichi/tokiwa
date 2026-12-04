import { expect, test } from "bun:test";
import { createTestRenderer } from "@opentui/core/testing";
import { App } from "./app";
import { BackendClient, type SessionRef } from "./backend";

const row = (name: string, id: number, parent = ""): SessionRef => ({
  name,
  project: "work",
  cwd: "/w",
  clients: 0,
  identity: `1:$${id}:1`,
  parent,
  activity: [],
  managed: true,
});

/**
 * An app over a fake launcher. `snapshotDelay` holds each snapshot read; `endDelay` holds each end.
 * The host keeps listing a session until its end call returns.
 */
async function open(sessions: SessionRef[], { snapshotDelay = 0, endDelay = 0 } = {}) {
  const calls: string[][] = [];
  const alive = new Set(sessions.map((s) => s.name));
  const backend = new BackendClient("/fixture/tokiwa", async (args) => {
    calls.push(args);
    if (args[0] === "--snapshot") {
      // The read sees the sessions as they are when it starts.
      const seen = sessions.filter((s) => alive.has(s.name));
      await Bun.sleep(snapshotDelay);
      return JSON.stringify({ sessions: seen, projects: {} });
    }
    if (args[0] === "--end-confirmed") {
      await Bun.sleep(endDelay);
      alive.delete(args[1]);
      return "The selected session ended.";
    }
    return "ok";
  });
  const t = await createTestRenderer({ width: 120, height: 30 });
  const app = new App(t.renderer, { spawn: false, backend, healthConfig: "/nonexistent/health.json" });
  app.animate = false;
  await app.refreshSessions();
  app.focusSessions();
  const names = () => app.sessionRows().map((r) => r.name);
  return { t, app, calls, names };
}

test("an ended session leaves the list at once, and a read that started before the end does not bring it back", async () => {
  const p = await open([row("lead", 1), row("other", 2)], { snapshotDelay: 300 });
  try {
    // A read starts while the session still runs, and answers after the end.
    const stale = p.app.refreshSessions();
    p.app.askEnd(p.app.remoteSessions.find((r) => r.name === "lead")!);
    const ended = p.app.endSession(false);
    for (let i = 0; i < 100 && p.names().includes("lead"); i++) await Bun.sleep(5);
    expect(p.names()).toEqual(["other"]);
    await stale;
    expect(p.names()).toEqual(["other"]);
    await ended;
    expect(p.names()).toEqual(["other"]);
  } finally {
    p.t.renderer.destroy();
  }
});

test("a session whose end failed stays in the list", async () => {
  const p = await open([row("lead", 1)]);
  p.app.backend.end = async () => {
    throw new Error("The workstation refused.");
  };
  try {
    p.app.askEnd(p.app.remoteSessions[0]);
    await p.app.endSession(false);
    expect(p.names()).toEqual(["lead"]);
  } finally {
    p.t.renderer.destroy();
  }
});

test("a session and its shells end at the same time, not one after another", async () => {
  const p = await open([row("lead", 1), row("shell-a", 2, "$1"), row("shell-b", 3, "$1")], { endDelay: 300 });
  try {
    p.app.askEnd(p.app.remoteSessions.find((r) => r.name === "lead")!);
    const started = Date.now();
    await p.app.endSession(false);
    expect(Date.now() - started).toBeLessThan(800);
    expect(p.calls.filter((c) => c[0] === "--end-confirmed").map((c) => c[1]).sort()).toEqual([
      "lead",
      "shell-a",
      "shell-b",
    ]);
    expect(p.names()).toEqual([]);
  } finally {
    p.t.renderer.destroy();
  }
});

test("an ended session with an open view does not come back through its view", async () => {
  const p = await open([row("lead", 1), row("other", 2)]);
  try {
    const view = p.app.startShell("lead", true, "/tmp", ["/bin/sh", "-c", "exec cat"])!;
    view.remote = p.app.remoteSessions.find((r) => r.name === "lead");
    p.app.askEnd(view.remote!);
    await p.app.endSession(false);
    expect(p.names()).not.toContain("lead");
  } finally {
    p.t.renderer.destroy();
  }
});

test("an end that returns leaves the list before the slower ends return", async () => {
  const p = await open([row("lead", 1), row("shell-a", 2, "$1")]);
  let release = () => {};
  // The end of shell-a waits for release; both go through the fake host, which then lists neither.
  const end = p.app.backend.end.bind(p.app.backend);
  p.app.backend.end = (ref, confirmation) =>
    ref.name === "shell-a"
      ? new Promise((r) => (release = () => r(end(ref, confirmation))))
      : end(ref, confirmation);
  try {
    p.app.askEnd(p.app.remoteSessions.find((r) => r.name === "lead")!);
    const ended = p.app.endSession(false);
    for (let i = 0; i < 100 && p.names().includes("lead"); i++) await Bun.sleep(5);
    expect(p.names()).toEqual(["shell-a"]);
    release();
    await ended;
    expect(p.names()).toEqual([]);
  } finally {
    p.t.renderer.destroy();
  }
});

test("a session that was created and then ended does not come back from its creation hold", async () => {
  const p = await open([]);
  try {
    const made = row("fresh", 5);
    p.app.created.set("fresh", { ref: made, at: p.app.now() });
    p.app.remoteSessions = [made];
    p.app.forgetEnded([made]);
    // A read that started before the creation does not list it.
    p.app.remoteSessions = p.app.keepCreated([], p.app.now() - 1000);
    expect(p.app.remoteSessions.map((r) => r.name)).toEqual([]);
  } finally {
    p.t.renderer.destroy();
  }
});
