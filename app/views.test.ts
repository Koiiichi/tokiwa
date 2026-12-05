/**
 * Switching between open views: the view that comes forward after a close keeps the keyboard, in
 * the order of most recent use.
 */
import { test, expect } from "bun:test";
import { createTestRenderer } from "@opentui/core/testing";
import { App, type Shell } from "./app";
import { BackendClient } from "./backend";
import { landingPrevious, landingSessions } from "./landing-fixture";
import { stateGuides } from "./sessions";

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

/** The line of a session row in the frame. */
const rowLine = (w: Awaited<ReturnType<typeof workspace>>, name: string) =>
  w.lines().find((l) => new RegExp(`[◆◇◈○· ] ${name}\\b`).test(l.slice(0, 44)))!;

test("a hidden open view has a faint ▏ on its row", async () => {
  const w = await workspace();
  try {
    await w.attach("web-lead");
    await w.attach("coder-lead");
    w.app.returnToTerminal();
    w.app.drawSessions();
    await w.t.renderOnce();
    expect(rowLine(w, "web-lead").trimStart()).toMatch(/^▏ /);
    expect(rowLine(w, "coder-lead").trimStart()).toMatch(/^▎ /);
    expect(rowLine(w, "claude-test")).not.toContain("▏");
  } finally {
    await w.dispose();
  }
});

test("an ended view has no ▏", async () => {
  const w = await workspace();
  try {
    await w.attach("web-lead");
    await w.attach("coder-lead");
    w.app.returnToTerminal();
    w.view("web-lead").exited = true;
    w.app.drawSessions();
    await w.t.renderOnce();
    expect(rowLine(w, "web-lead")).not.toContain("▏");
  } finally {
    await w.dispose();
  }
});

test("the footer says a hidden view is open in this window", async () => {
  const w = await workspace(220);
  try {
    await w.attach("web-lead");
    await w.attach("coder-lead");
    w.app.focusSessions();
    w.app.footerNotice = undefined;
    await w.t.renderOnce();
    const y = w.lines().indexOf(rowLine(w, "web-lead"));
    await w.t.mockMouse.moveTo(rowLine(w, "web-lead").indexOf("web-lead") + 2, y);
    await w.t.renderOnce();
    expect(w.footer()).toContain("open in this window · enter shows it");
  } finally {
    await w.dispose();
  }
});

test("the guide of a hidden view says so in its two long forms", () => {
  const forms = stateGuides("web-lead", "quiet", 0, false, true).map((f) =>
    f.map((s) => s.text).join(""),
  );
  expect(forms[0]).toEndWith(" · open in this window · enter shows it");
  expect(forms[1]).toEndWith(" · open in this window · enter shows it");
  expect(forms[2]).toEndWith(" · open here");
});

test("a narrow footer says a hidden view is open here", async () => {
  const w = await workspace();
  try {
    await w.attach("web-lead");
    await w.attach("coder-lead");
    w.app.focusSessions();
    w.app.footerNotice = undefined;
    await w.t.renderOnce();
    const y = w.lines().indexOf(rowLine(w, "web-lead"));
    await w.t.mockMouse.moveTo(rowLine(w, "web-lead").indexOf("web-lead") + 2, y);
    await w.t.renderOnce();
    expect(w.footer()).toEndWith("· open here");
  } finally {
    await w.dispose();
  }
});

/** Ctrl+K, then Tab. */
const switchKey = async (w: Awaited<ReturnType<typeof workspace>>) => {
  w.t.mockInput.pressKey("k", { ctrl: true });
  await pause();
  w.t.mockInput.pressTab();
  await pause();
  await w.t.renderOnce();
};

test("ctrl+k tab shows the previous view and a second press returns", async () => {
  const w = await workspace();
  try {
    await w.attach("web-lead");
    await w.attach("coder-lead");
    w.app.returnToTerminal();
    await w.t.renderOnce();
    await switchKey(w);
    expect(w.app.palette).toBeUndefined();
    expect(w.front().name).toBe("web-lead");
    expect(w.front().terminal.focused).toBe(true);
    await switchKey(w);
    expect(w.front().name).toBe("coder-lead");
    expect(w.front().terminal.focused).toBe(true);
  } finally {
    await w.dispose();
  }
});

test("ctrl+k tab works from the list", async () => {
  const w = await workspace();
  try {
    await w.attach("web-lead");
    await w.attach("coder-lead");
    w.app.focusSessions();
    await w.t.renderOnce();
    await switchKey(w);
    expect(w.front().name).toBe("web-lead");
    expect(w.app.listFocused).toBe(false);
    expect(w.front().terminal.focused).toBe(true);
  } finally {
    await w.dispose();
  }
});

test("ctrl+k tab does nothing with one live view", async () => {
  const w = await workspace();
  try {
    await w.attach("web-lead");
    await w.attach("coder-lead");
    w.app.returnToTerminal();
    w.view("web-lead").exited = true;
    await w.t.renderOnce();
    await switchKey(w);
    expect(w.front().name).toBe("coder-lead");
    // Tab is no search text: the search stays open and empty.
    expect(w.app.palette).toBeDefined();
    expect(w.app.search?.value ?? "").toBe("");
  } finally {
    await w.dispose();
  }
});

test("the footer shows switch only with two live views", async () => {
  const w = await workspace(160);
  try {
    await w.attach("web-lead");
    w.app.returnToTerminal();
    w.app.footerNotice = undefined;
    w.app.footerSignature = "";
    w.app.drawFooter();
    await w.t.renderOnce();
    expect(w.footer()).not.toContain("switch");
    await w.attach("coder-lead");
    w.app.returnToTerminal();
    w.app.footerNotice = undefined;
    w.app.footerSignature = "";
    w.app.drawFooter();
    await w.t.renderOnce();
    expect(w.footer()).toContain("switch ctrl+k tab");
    // The list's footer puts the key first.
    w.app.focusSessions();
    w.app.footerSignature = "";
    w.app.drawFooter();
    await w.t.renderOnce();
    expect(w.footer()).toContain("esc terminal · ctrl+k tab switch · z focus");
  } finally {
    await w.dispose();
  }
});

test("an 80-column footer keeps its key labels with a second view open", async () => {
  const w = await workspace(80);
  try {
    await w.attach("web-lead");
    await w.attach("coder-lead");
    w.app.returnToTerminal();
    w.app.footerNotice = undefined;
    w.app.footerSignature = "";
    w.app.drawFooter();
    await w.t.renderOnce();
    expect(w.footer()).toContain("detach ctrl+k d");
    w.app.focusSessions();
    w.app.footerSignature = "";
    w.app.drawFooter();
    await w.t.renderOnce();
    expect(w.footer()).toContain("enter attach");
  } finally {
    await w.dispose();
  }
});

test("a live view comes forward before an ended one", async () => {
  const w = await workspace();
  try {
    await w.attach("web-lead");
    await w.attach("coder-lead");
    await w.attach("claude-test");
    w.view("coder-lead").exited = true;
    w.app.returnToTerminal();
    await w.detached(w.view("claude-test"));
    expect(w.front().name).toBe("web-lead");
    expect(w.front().terminal.focused).toBe(true);
  } finally {
    await w.dispose();
  }
});

test("a view that opened while the person was elsewhere is reachable with the switch", async () => {
  const w = await workspace(160);
  try {
    await w.attach("web-lead");
    w.app.focusSessions();
    w.app.listSelection = w.app.sessionRows().findIndex((r) => r.name === "coder-lead");
    w.t.mockInput.pressEnter();
    for (let i = 0; i < 50 && w.app.remotePending.size === 0; i++) await pause(5);
    w.app.show("health");
    for (let i = 0; i < 100 && w.app.remotePending.size; i++) await pause(20);
    await pause();
    w.app.leaveHealth();
    await w.t.renderOnce();
    const coder = w.app.shells.find((s) => s.name === "coder-lead");
    expect(coder).toBeDefined();
    expect(w.front().name).not.toBe("coder-lead");
    expect(w.app.previousView()?.name).toBe("coder-lead");
  } finally {
    await w.dispose();
  }
});

test("a closed split pane leaves the order of recent views", async () => {
  const w = await workspace();
  try {
    await w.attach("web-lead");
    await w.attach("coder-lead");
    const [a, b] = [w.view("web-lead"), w.view("coder-lead")];
    w.app.pair = [a, b];
    w.app.closeAuxiliary(true);
    expect(w.app.recent).not.toContain(b);
    expect(w.app.recent).toContain(a);
  } finally {
    await w.dispose();
  }
});

test("a switch whose target closed while it waited for a question changes nothing", async () => {
  const w = await workspace();
  try {
    await w.attach("web-lead");
    await w.attach("coder-lead");
    await w.attach("claude-test");
    w.app.returnToTerminal();
    // The question of a busy temp shell holds the switch.
    let held = () => {};
    w.app.confirmLeave = (run: () => void) => void (held = run);
    w.app.runAction("switch-view");
    const target = w.view("coder-lead");
    w.app.discardView(target);
    const front = w.front();
    held();
    expect(w.app.active).toBeGreaterThanOrEqual(0);
    expect(w.front()).toBe(front);
  } finally {
    await w.dispose();
  }
});

test("a live view comes forward before an ended split partner", async () => {
  const w = await workspace();
  try {
    await w.attach("web-lead");
    await w.attach("coder-lead");
    await w.attach("claude-test");
    const [a, b] = [w.view("web-lead"), w.view("coder-lead")];
    a.exited = true;
    w.app.pair = [a, b];
    w.app.active = w.app.shells.indexOf(b);
    w.app.returnToTerminal();
    await w.detached(b);
    expect(w.front().name).toBe("claude-test");
    expect(w.front().terminal.focused).toBe(true);
  } finally {
    await w.dispose();
  }
});

test("in the list, a row with an open view offers d detach for that view", async () => {
  const w = await workspace(160);
  try {
    await w.attach("web-lead");
    w.app.focusSessions();
    w.app.listSelection = w.app.sessionRows().findIndex((r) => r.name === "web-lead");
    w.app.footerNotice = undefined;
    w.app.footerSignature = "";
    w.app.drawFooter();
    await w.t.renderOnce();
    expect(w.footer()).toContain("d detach");
    const detached: string[] = [];
    w.view("web-lead").adapter.detach = () => void detached.push("web-lead");
    w.t.mockInput.pressKey("d");
    await pause();
    expect(detached).toEqual(["web-lead"]);
  } finally {
    await w.dispose();
  }
});

test("in the list, with another row selected, the footer names the pane's session for ctrl+k d", async () => {
  const w = await workspace(160);
  try {
    await w.attach("web-lead");
    w.app.focusSessions();
    w.app.listSelection = w.app.sessionRows().findIndex((r) => r.name === "claude-test");
    w.app.footerNotice = undefined;
    w.app.footerSignature = "";
    w.app.drawFooter();
    await w.t.renderOnce();
    expect(w.footer()).toContain("ctrl+k d detach web-lead");
    expect(w.footer()).not.toMatch(/(^|· )d detach/);
    const detached: string[] = [];
    w.view("web-lead").adapter.detach = () => void detached.push("web-lead");
    w.t.mockInput.pressKey("k", { ctrl: true });
    await pause();
    await w.t.mockInput.typeText("d");
    await pause();
    expect(detached).toEqual(["web-lead"]);
  } finally {
    await w.dispose();
  }
});

test("the list footer follows the selection between an attached and an unattached row", async () => {
  const w = await workspace(160);
  try {
    await w.attach("web-lead");
    w.app.focusSessions();
    w.app.footerNotice = undefined;
    const rows = w.app.sessionRows();
    w.app.listSelection = rows.findIndex((r) => r.name === "web-lead");
    w.app.drawSessions();
    w.app.footerSignature = "";
    w.app.drawFooter();
    await w.t.renderOnce();
    expect(w.footer()).toContain("d detach");
    // The row after web-lead has no view.
    w.t.mockInput.pressArrow("down");
    await pause();
    await w.t.renderOnce();
    expect(w.app.sessionRows()[w.app.listSelection].shell).toBeUndefined();
    expect(w.footer()).toContain("ctrl+k d detach web-lead");
    w.t.mockInput.pressArrow("up");
    await pause();
    await w.t.renderOnce();
    expect(w.footer()).not.toContain("ctrl+k d detach");
    expect(w.footer()).toContain("d detach");
  } finally {
    await w.dispose();
  }
});

test("a split view out of a single-view layout has the ▏ mark", async () => {
  const w = await workspace(80, 12);
  try {
    await w.attach("web-lead");
    await w.attach("coder-lead");
    const [a, b] = [w.view("web-lead"), w.view("coder-lead")];
    w.app.pair = [a, b];
    w.app.active = w.app.shells.indexOf(b);
    w.app.layoutPanes();
    const row = w.app.sessionRows().find((r) => r.name === "web-lead")!;
    expect(a.pane.visible).toBe(false);
    expect(w.app.hiddenView(row)).toBe(true);
  } finally {
    await w.dispose();
  }
});

test("a session that ends by itself gives the keyboard to the list, not to another view", async () => {
  const w = await workspace();
  try {
    await w.attach("web-lead");
    await w.attach("coder-lead");
    w.app.returnToTerminal();
    const shell = w.view("coder-lead");
    // No detach was asked: the transport reports that the session ended.
    shell.startupOutput = "[exited]\n";
    w.app.afterExit(shell);
    await pause(20);
    expect(w.app.listFocused).toBe(true);
    expect(w.app.shells.some((s) => s.terminal.focused)).toBe(false);
  } finally {
    await w.dispose();
  }
});

test("the row marks: a faint hairline out of the pane, a neutral bar in the pane, never a status colour", async () => {
  const w = await workspace();
  try {
    await w.attach("web-lead");
    await w.attach("coder-lead");
    w.app.focusSessions();
    const row = (name: string) => w.app.sessionRows().find((r) => r.name === name)!;
    expect(w.app.rowMarker(row("web-lead"), false)).toEqual({ text: "▏ ", tone: "mark" });
    expect(w.app.rowMarker(row("coder-lead"), false)).toEqual({ text: "▎ ", tone: "value" });
    expect(w.app.rowMarker(row("claude-test"), false)).toEqual({ text: "  ", tone: "mark" });
    expect(w.app.rowMarker(row("claude-test"), true)).toEqual({ text: "› ", tone: "accent" });
    // While the terminal has the keyboard, its own edge is lit and the bar dims.
    w.app.returnToTerminal();
    expect(w.app.rowMarker(row("coder-lead"), false)).toEqual({ text: "▎ ", tone: "dim" });
  } finally {
    await w.dispose();
  }
});

test("a blank line parts an open project's title from its first row", async () => {
  const w = await workspace();
  try {
    w.app.drawSessions();
    await w.t.renderOnce();
    const lines = w.lines();
    const title = lines.findIndex((l) => /^\s+service-a-wt\/fix-pr\b/.test(l.slice(0, 44)));
    expect(title).toBeGreaterThanOrEqual(0);
    expect(lines[title + 1].slice(0, 30).trim()).toBe("");
    expect(lines[title + 2]).toMatch(/[◆◇◈○·] \w/);
    // A closed project has no rows under it, so no blank line follows its title for them.
    const first = w.app.sessionTree().find((e) => e.kind === "project" && e.depth === 0);
    w.app.collapsed.add(first?.kind === "project" ? first.path : "");
    w.app.drawSessions();
    await w.t.renderOnce();
    const closed = w.lines();
    const t2 = closed.findIndex((l) => l.includes("▸ service-a-wt/fix-pr") || /▸ \S/.test(l.slice(0, 44)));
    // The line after a closed title is the gap before the next project, then that title.
    expect(closed[t2 + 1].slice(0, 30).trim()).toBe("");
    expect(closed[t2 + 2].slice(0, 30).trim()).not.toBe("");
  } finally {
    await w.dispose();
  }
});
