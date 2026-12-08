/**
 * The fifth view: with four views open, an attach makes room by closing an ended view or by detaching the least
 * recently used remote view that is not on screen. It never closes a local shell; then it warns instead.
 */
import { test, expect } from "bun:test";
import { createTestRenderer } from "@opentui/core/testing";
import { App, type Shell } from "./app";
import { BackendClient } from "./backend";
import { landingPrevious, landingSessions } from "./landing-fixture";

const pause = (ms = 80) => Bun.sleep(ms);

async function workspace(width = 120, height = 30) {
  const t = await createTestRenderer({ width, height });
  const reads = [landingPrevious];
  const backend = new BackendClient("/fixture/tokiwa", async () =>
    JSON.stringify({ sessions: reads.shift() ?? landingSessions }),
  );
  backend.attachCommand = () => ["/bin/sleep", "30"];
  const app = new App(t.renderer, { backend, spawn: false });
  await app.refreshSessions();
  await app.refreshSessions();
  app.focusSessions();
  await t.renderOnce();
  const detaches: string[] = [];
  /** A detach ends the transport, as tmux does when it detaches the client. */
  const endOnDetach = (shell: Shell) => {
    shell.adapter.detach = () => {
      detaches.push(shell.name);
      shell.adapter.closeTransport();
    };
  };
  const attach = async (name: string) => {
    app.focusSessions();
    app.listSelection = app.sessionRows().findIndex((r) => r.name === name);
    t.mockInput.pressEnter();
    for (let i = 0; i < 50 && app.remotePending.size === 0; i++) await pause(5);
    for (let i = 0; i < 100 && app.remotePending.size; i++) await pause(20);
    await pause();
    for (const s of app.shells) endOnDetach(s);
    await t.renderOnce();
  };
  const names = () => app.shells.map((s) => s.name);
  const notice = () => app.footerNotice?.text ?? "";
  const dispose = async () => {
    const children = app.shells.map((s) => s.child.exited);
    await t.dispose();
    await Promise.all(children);
  };
  return { t, app, attach, names, notice, detaches, dispose };
}

test("a fifth attach detaches the least recently used remote view that is not on screen", async () => {
  const w = await workspace();
  try {
    for (const name of ["web-lead", "coder-lead", "claude-test", "tools"])
      await w.attach(name);
    expect(w.names()).toEqual([
      "web-lead",
      "coder-lead",
      "claude-test",
      "tools",
    ]);
    await w.attach("setup");
    expect(w.detaches).toEqual(["web-lead"]);
    expect(w.names()).toContain("setup");
    expect(w.names()).not.toContain("web-lead");
    expect(w.app.shells[w.app.active].name).toBe("setup");
    expect(w.notice()).toContain("detached web-lead to open setup");
  } finally {
    await w.dispose();
  }
});

test("a fifth attach closes an ended view before it detaches a live one", async () => {
  const w = await workspace();
  try {
    for (const name of ["web-lead", "coder-lead", "claude-test", "tools"])
      await w.attach(name);
    w.app.shells.find((s) => s.name === "claude-test")!.exited = true;
    await w.attach("setup");
    expect(w.detaches).toEqual([]);
    expect(w.names()).toEqual(["web-lead", "coder-lead", "tools", "setup"]);
  } finally {
    await w.dispose();
  }
});

test("with no view that can go, a fifth attach warns and opens nothing", async () => {
  const w = await workspace();
  try {
    for (const name of ["web-lead", "coder-lead", "claude-test", "tools"])
      await w.attach(name);
    // Local shells are never closed for room: their programs would end. Mark every view local.
    for (const s of w.app.shells) s.remote = undefined;
    await w.attach("setup");
    expect(w.detaches).toEqual([]);
    expect(w.names()).not.toContain("setup");
    expect(w.notice()).toContain("Four views are open");
    expect(w.notice()).toContain("setup");
  } finally {
    await w.dispose();
  }
});

test("a temp view never detaches for room, because its host session would end", async () => {
  const w = await workspace();
  try {
    for (const name of ["web-lead", "coder-lead", "claude-test", "tools"]) await w.attach(name);
    w.app.shells.find((s) => s.name === "web-lead")!.temp = true;
    await w.attach("setup");
    expect(w.detaches).toEqual(["coder-lead"]);
    expect(w.names()).toContain("web-lead");
  } finally {
    await w.dispose();
  }
});

test("a view that a person already detaches frees the place; no second view detaches", async () => {
  const w = await workspace();
  try {
    for (const name of ["web-lead", "coder-lead", "claude-test", "tools"]) await w.attach(name);
    const leaving = w.app.shells.find((s) => s.name === "claude-test")!;
    leaving.detaching = true;
    setTimeout(() => leaving.adapter.closeTransport(), 150);
    await w.attach("setup");
    expect(w.detaches).toEqual([]);
    expect(w.names()).toEqual(["web-lead", "coder-lead", "tools", "setup"]);
  } finally {
    await w.dispose();
  }
});

test("a detach that does not finish in time says so and opens nothing", async () => {
  const w = await workspace();
  try {
    for (const name of ["web-lead", "coder-lead", "claude-test", "tools"]) await w.attach(name);
    w.app.roomWaitMs = 200;
    w.app.shells.find((s) => s.name === "web-lead")!.adapter.detach = () => {};
    await w.attach("setup");
    expect(w.names()).not.toContain("setup");
    expect(w.notice()).toContain("web-lead is still detaching");
    expect(w.notice()).not.toContain("local shell");
  } finally {
    await w.dispose();
  }
});

test("a person who moves during the wait keeps their place", async () => {
  const w = await workspace();
  try {
    for (const name of ["web-lead", "coder-lead", "claude-test", "tools"]) await w.attach(name);
    const slow = w.app.shells.find((s) => s.name === "web-lead")!;
    slow.adapter.detach = () => void setTimeout(() => slow.adapter.closeTransport(), 300);
    const coder = w.app.shells.find((s) => s.name === "coder-lead")!;
    setTimeout(() => {
      w.app.active = w.app.shells.indexOf(coder);
      w.app.show("shell");
    }, 100);
    await w.attach("setup");
    expect(w.names()).toContain("setup");
    expect(w.app.shells[w.app.active].name).toBe("coder-lead");
  } finally {
    await w.dispose();
  }
});
