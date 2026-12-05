/**
 * Switching between open views: the view that comes forward after a close keeps the keyboard, in
 * the order of most recent use.
 */
import { test, expect } from "bun:test";
import { createTestRenderer } from "@opentui/core/testing";
import { App, type Shell } from "./app";
import { BackendClient } from "./backend";
import { landingPrevious, landingSessions } from "./landing-fixture";

const pause = (ms = 80) => Bun.sleep(ms);

/** The workspace after two snapshot reads, with the keyboard in the list. */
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
  const lines = () => t.captureCharFrame().split("\n");
  const attach = async (name: string) => {
    app.focusSessions();
    app.listSelection = app.sessionRows().findIndex((r) => r.name === name);
    t.mockInput.pressEnter();
    for (let i = 0; i < 50 && app.remotePending.size === 0; i++) await pause(5);
    for (let i = 0; i < 50 && app.remotePending.size; i++) await pause(20);
    await pause();
    await t.renderOnce();
  };
  const view = (name: string) => app.shells.find((s) => s.name === name)!;
  const front = () => app.shells[app.active];
  /** A detach of the view whose transport then ends. */
  const detached = async (shell: Shell) => {
    shell.detaching = true;
    app.afterExit(shell);
    await pause(20);
    await t.renderOnce();
  };
  const footer = () => lines().at(-2)!.trim();
  const dispose = async () => {
    const children = app.shells.map((s) => s.child.exited);
    await t.dispose();
    await Promise.all(children);
  };
  return { t, app, lines, attach, view, front, detached, footer, dispose };
}

test("a detach brings the previous view forward with the keyboard in it", async () => {
  const w = await workspace();
  try {
    await w.attach("web-lead");
    await w.attach("coder-lead");
    expect(w.front().name).toBe("coder-lead");
    await w.detached(w.view("coder-lead"));
    expect(w.front().name).toBe("web-lead");
    expect(w.app.listFocused).toBe(false);
    expect(w.front().terminal.focused).toBe(true);
    expect(w.footer()).toContain("detach");
  } finally {
    await w.dispose();
  }
});

test("the most recently used view comes forward, not the first one", async () => {
  const w = await workspace();
  try {
    await w.attach("web-lead");
    await w.attach("coder-lead");
    await w.attach("claude-test");
    // The first view in the app's list is web-lead; coder-lead was used last before claude-test.
    await w.attach("coder-lead");
    await w.attach("claude-test");
    await w.detached(w.view("claude-test"));
    expect(w.front().name).toBe("coder-lead");
  } finally {
    await w.dispose();
  }
});

test("the keyboard stays in the list when the list had it as the view closed", async () => {
  const w = await workspace();
  try {
    await w.attach("web-lead");
    await w.attach("coder-lead");
    const shell = w.view("coder-lead");
    shell.detaching = true;
    w.app.focusSessions();
    await w.detached(shell);
    expect(w.app.listFocused).toBe(true);
  } finally {
    await w.dispose();
  }
});

test("the last view that closes gives the keyboard to the list", async () => {
  const w = await workspace();
  try {
    await w.attach("web-lead");
    await w.detached(w.view("web-lead"));
    expect(w.app.shells).toEqual([]);
    expect(w.app.listFocused).toBe(true);
  } finally {
    await w.dispose();
  }
});

test("closing a hidden view leaves the front view and the keyboard alone", async () => {
  const w = await workspace();
  try {
    await w.attach("web-lead");
    await w.attach("coder-lead");
    w.app.returnToTerminal();
    await w.t.renderOnce();
    await w.detached(w.view("web-lead"));
    expect(w.front().name).toBe("coder-lead");
    expect(w.app.listFocused).toBe(false);
    expect(w.front().terminal.focused).toBe(true);
  } finally {
    await w.dispose();
  }
});

test("a detach in a split pair brings the other view of the pair forward", async () => {
  const w = await workspace();
  try {
    await w.attach("web-lead");
    await w.attach("coder-lead");
    await w.attach("claude-test");
    const [a, b] = [w.view("web-lead"), w.view("coder-lead")];
    w.app.pair = [a, b];
    w.app.active = w.app.shells.indexOf(b);
    w.app.returnToTerminal();
    await w.t.renderOnce();
    await w.detached(b);
    expect(w.front().name).toBe("web-lead");
    expect(w.app.pair).toBeUndefined();
    expect(w.front().terminal.focused).toBe(true);
  } finally {
    await w.dispose();
  }
});
