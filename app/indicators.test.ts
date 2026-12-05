import { test, expect } from "bun:test";
import { createTestRenderer } from "@opentui/core/testing";
import { App } from "./app";
import { BackendClient, type SessionRef } from "./backend";
import { landingPrevious, landingSessions } from "./landing-fixture";

const pause = (ms = 80) => Bun.sleep(ms);

/**
 * The workspace after two snapshot reads, with the keyboard in the list. `snapshot.current`
 * answers later reads. An attached session gets a transport that stays open and prints nothing,
 * or the command in `transports`.
 */
async function workspace(width = 120, height = 30) {
  const t = await createTestRenderer({ width, height });
  const snapshot = { current: landingSessions };
  const reads = [landingPrevious];
  const backend = new BackendClient("/fixture/tokiwa", async () =>
    JSON.stringify({ sessions: reads.shift() ?? snapshot.current }),
  );
  const transports: Record<string, string[]> = {};
  backend.attachCommand = (ref) => transports[ref.name] ?? ["/bin/sleep", "30"];
  const app = new App(t.renderer, { backend, spawn: false });
  await app.refreshSessions();
  await app.refreshSessions();
  app.focusSessions();
  await t.renderOnce();
  const frame = () => t.captureCharFrame().split("\n");
  const row = (name: string) =>
    frame().find((line) => new RegExp(`[◆◇◈○·] ${name}\\b`).test(line)) ?? "";
  /** Attach a session from the list with Enter, as the owner does. */
  const attach = async (name: string) => {
    app.focusSessions();
    app.listSelection = app.sessionRows().findIndex((r) => r.name === name);
    t.mockInput.pressEnter();
    for (let i = 0; i < 50 && app.remotePending.size === 0; i++) await pause(5);
    for (let i = 0; i < 50 && app.remotePending.size; i++) await pause(20);
    await pause();
    await t.renderOnce();
  };
  const dispose = async () => {
    const children = app.shells.map((s) => s.child.exited);
    await t.dispose();
    await Promise.all(children);
  };
  return { t, app, snapshot, transports, frame, row, attach, dispose };
}

const withBell = (name: string, bell: boolean): SessionRef[] =>
  landingSessions.map((s) => (s.name === name ? { ...s, bell } : s));

test("each row has one status glyph before its name and a word only for an action", async () => {
  const w = await workspace();
  try {
    expect(w.row("web-lead")).toContain("◆ web-lead¹");
    expect(w.row("setup2")).toContain("◆ setup2");
    expect(w.row("claude-test")).toContain("◇ claude-test");
    expect(w.row("tools")).toContain("◇ tools¹");
    expect(w.row("coder-lead")).toMatch(/◈ coder-lead +needs you/);
    expect(w.row("nightly")).toMatch(/· nightly +exited/);
    const list = w.frame().join("\n");
    for (const word of ["output", "quiet", "client"])
      expect(list).not.toContain(word);
    // The top bar carries no session status.
    expect(w.frame()[2].trim()).toBe("Workspace  Health");
  } finally {
    await w.dispose();
  }
});

test("the session in the pane has a left bar, and its own client is not counted", async () => {
  const w = await workspace();
  try {
    await w.attach("web-lead");
    expect(w.app.shells[0].terminal.focused).toBe(true);
    const line = w.row("web-lead");
    expect(line).toMatch(/^ *▎ [◆◇] web-lead /);
    expect(line).not.toContain("¹");
    // Other rows keep an empty bar column.
    expect(w.row("tools")).toMatch(/^ {4}◇ tools¹/);
    expect(w.frame()[2].trim()).toBe("Workspace  Health");
  } finally {
    await w.dispose();
  }
});

test("attaching a session clears its needs-you state until the bell rings again", async () => {
  const w = await workspace();
  try {
    expect(w.row("coder-lead")).toContain("needs you");
    await w.attach("coder-lead");
    // The snapshot still reports the bell, for example from another window of the session.
    await w.app.refreshSessions();
    await w.t.renderOnce();
    expect(w.row("coder-lead")).not.toContain("needs you");
    expect(w.row("coder-lead")).not.toContain("◈");
    // A read without the bell, then a new bell.
    w.snapshot.current = withBell("coder-lead", false);
    await w.app.refreshSessions();
    w.snapshot.current = withBell("coder-lead", true);
    await w.app.refreshSessions();
    await w.t.renderOnce();
    expect(w.row("coder-lead")).toMatch(/◈ coder-lead +needs you/);
  } finally {
    await w.dispose();
  }
});

test("a session that asks for a person needs you until it is brought forward, then again on a new request", async () => {
  const w = await workspace();
  const asking = (name: string, at: number): SessionRef[] =>
    withBell("coder-lead", false).map((s) =>
      s.name === name ? { ...s, attention: at } : s,
    );
  try {
    // The bell is lost while a client has the session open; the mark is not.
    w.snapshot.current = asking("setup", 1700000000);
    await w.app.refreshSessions();
    await w.t.renderOnce();
    expect(w.row("setup")).toMatch(/◈ setup +needs you/);
    await w.attach("setup");
    await w.app.refreshSessions();
    await w.t.renderOnce();
    expect(w.row("setup")).not.toContain("needs you");
    // A new request has a new time.
    w.snapshot.current = asking("setup", 1700000300);
    await w.app.refreshSessions();
    await w.t.renderOnce();
    expect(w.row("setup")).toContain("needs you");
  } finally {
    await w.dispose();
  }
});

test("a transport that ends shows the session as view closed", async () => {
  const w = await workspace();
  w.transports.setup = ["/bin/sh", "-c", "exit 0"];
  try {
    await w.attach("setup");
    for (let i = 0; i < 50 && !w.app.shells[0].exited; i++) await pause(20);
    w.app.updateActivity();
    await w.t.renderOnce();
    expect(w.row("setup")).toMatch(/○ setup +view closed/);
  } finally {
    await w.dispose();
  }
});

const DETACHED = String.raw`printf 'Starting session\r\n[detached (from session setup)]\r\n\r\n\r\nExiting session with sessionId: x.\r\n\033[?1000l\033>\033[?25h'`;
const ended = async (w: Awaited<ReturnType<typeof workspace>>) => {
  for (let i = 0; i < 100 && w.app.shells.some((s) => !s.exited); i++)
    await pause(20);
  await pause(60);
  w.app.updateActivity();
  await w.t.renderOnce();
};

test("a dropped view's row returns to its session state after a minute", async () => {
  const w = await workspace();
  w.transports.setup = ["/bin/sh", "-c", "exit 1"];
  try {
    await w.attach("setup");
    await ended(w);
    expect(w.row("setup")).toMatch(/○ setup +view closed/);
    w.app.shells[0].endedAt = w.app.now() - 61000;
    w.app.updateActivity();
    await w.t.renderOnce();
    expect(w.row("setup")).not.toContain("view closed");
    expect(w.app.shells).toHaveLength(1);
  } finally {
    await w.dispose();
  }
});

test("a detach closes the view and returns to the list", async () => {
  const w = await workspace();
  w.transports.setup = ["/bin/sh", "-c", `${DETACHED}; exit 0`];
  try {
    await w.attach("setup");
    await ended(w);
    expect(w.app.shells).toEqual([]);
    expect(w.row("setup")).not.toContain("view closed");
    const frame = w.t.captureCharFrame();
    expect(frame).toContain("No session attached");
    expect(frame).toContain("detached setup · it keeps running");
    expect(w.app.sessionRows()[w.app.listSelection].name).toBe("setup");
  } finally {
    await w.dispose();
  }
});

test("a session that ended closes its view", async () => {
  const w = await workspace();
  w.transports.setup = ["/bin/sh", "-c", "printf '[exited]\\r\\n'; exit 0"];
  try {
    await w.attach("setup");
    await ended(w);
    expect(w.app.shells).toEqual([]);
    expect(w.t.captureCharFrame()).toContain("setup ended");
  } finally {
    await w.dispose();
  }
});

test("the word detached in old output does not close the view", async () => {
  const w = await workspace();
  w.transports.setup = [
    "/bin/sh",
    "-c",
    "printf '[detached (from session setup)]\\r\\nmore output\\r\\n'; exit 0",
  ];
  try {
    await w.attach("setup");
    await ended(w);
    expect(w.app.shells).toHaveLength(1);
    expect(w.row("setup")).toMatch(/○ setup +view closed/);
  } finally {
    await w.dispose();
  }
});

test("d closes the view of a dropped connection", async () => {
  const w = await workspace();
  w.transports.setup = ["/bin/sh", "-c", "exit 1"];
  try {
    await w.attach("setup");
    await ended(w);
    expect(w.app.shells).toHaveLength(1);
    expect(w.t.captureCharFrame()).toContain("close view");
    await w.t.mockInput.typeText("d");
    await pause();
    await w.t.renderOnce();
    expect(w.app.shells).toEqual([]);
    expect(w.row("setup")).not.toContain("view closed");
  } finally {
    await w.dispose();
  }
});

test("a detach from the app closes the view without the tmux message", async () => {
  const w = await workspace();
  w.transports.setup = ["/bin/sh", "-c", "read x; exit 0"];
  try {
    await w.attach("setup");
    w.app.detachPane();
    w.app.shells[0].adapter.closeTransport();
    await ended(w);
    expect(w.app.shells).toEqual([]);
  } finally {
    await w.dispose();
  }
});

test("a detach that finishes late leaves the row that the owner moved to", async () => {
  const w = await workspace();
  w.transports.setup = ["/bin/sh", "-c", `sleep 0.5; ${DETACHED}; exit 0`];
  try {
    await w.attach("setup");
    w.app.focusSessions();
    await w.t.renderOnce();
    const start = w.app.listSelection;
    w.t.mockInput.pressArrow("up");
    await pause();
    const moved = w.app.sessionRows()[w.app.listSelection].name;
    expect(w.app.listSelection).not.toBe(start);
    await ended(w);
    expect(w.app.shells).toEqual([]);
    expect(w.app.sessionRows()[w.app.listSelection].name).toBe(moved);
  } finally {
    await w.dispose();
  }
});

test("a dropped connection leaves the row that the owner moved to", async () => {
  const w = await workspace();
  w.transports.setup = ["/bin/sh", "-c", "sleep 0.5; exit 1"];
  try {
    await w.attach("setup");
    w.app.focusSessions();
    await w.t.renderOnce();
    w.t.mockInput.pressArrow("up");
    await pause();
    const moved = w.app.sessionRows()[w.app.listSelection].name;
    expect(moved).not.toBe("setup");
    await ended(w);
    expect(w.app.sessionRows()[w.app.listSelection].name).toBe(moved);
  } finally {
    await w.dispose();
  }
});

test("a detach leaves the other view open and in front", async () => {
  const w = await workspace();
  w.transports.setup = ["/bin/sh", "-c", `sleep 0.4; ${DETACHED}; exit 0`];
  w.transports.tools = ["/bin/sh", "-c", "exec cat"];
  try {
    await w.attach("setup");
    await w.attach("tools");
    for (let i = 0; i < 100 && w.app.shells.length > 1; i++) await pause(20);
    await pause(60);
    await w.t.renderOnce();
    expect(w.app.shells.map((s) => s.name)).toEqual(["tools"]);
    expect(w.app.shells[w.app.active].name).toBe("tools");
    expect(w.app.pair).toBeUndefined();
  } finally {
    await w.dispose();
  }
});

const sorted = (names: string[]): SessionRef[] =>
  landingSessions.map((s) => ({ ...s, managed: !names.includes(s.name) }));

const COUNT = /\d+ background/;
const running = (name: string, command: string): SessionRef => ({
  ...sorted([name]).find((s) => s.name === name)!,
  activity: [{ pane: "%1", dead: false, command, screen: "" }],
});
/** A workspace whose snapshot marks `names` as sessions that a program made. */
async function withBackground(names: string[], width = 120) {
  const w = await workspace(width);
  w.snapshot.current = sorted(names);
  await w.app.refreshSessions();
  await w.app.refreshSessions();
  await w.t.renderOnce();
  return w;
}
const press = async (
  w: Awaited<ReturnType<typeof workspace>>,
  text: string,
) => {
  await w.t.mockInput.typeText(text);
  await pause();
  await w.t.renderOnce();
};

test("a session that a program made has no row, and the footer counts it", async () => {
  const w = await withBackground(["tools"]);
  try {
    const frame = w.t.captureCharFrame();
    expect(frame).toContain("1 background b");
    expect(w.row("tools")).toBe("");
    expect(w.app.sessionRows().map((r) => r.name)).not.toContain("tools");
  } finally {
    await w.dispose();
  }
});

test("the footer count follows the sessions, and leaves with the last one", async () => {
  const w = await withBackground(["tools"]);
  try {
    w.snapshot.current = sorted(["tools", "setup"]);
    await w.app.refreshSessions();
    await w.t.renderOnce();
    expect(w.t.captureCharFrame()).toContain("2 background b");
    w.snapshot.current = sorted([]);
    await w.app.refreshSessions();
    await w.t.renderOnce();
    expect(w.t.captureCharFrame()).not.toMatch(COUNT);
    await press(w, "b");
    expect(w.app.palette).toBeUndefined();
  } finally {
    await w.dispose();
  }
});

test("a narrow footer keeps the background count", async () => {
  const w = await withBackground(["tools"], 34);
  try {
    expect(w.t.captureCharFrame()).toMatch(COUNT);
  } finally {
    await w.dispose();
  }
});

test("b opens the background list, and b or esc closes it", async () => {
  const w = await withBackground(["tools"]);
  w.snapshot.current = [
    running("tools", "python3"),
    ...w.snapshot.current.filter((s) => s.name !== "tools"),
  ];
  try {
    await w.app.refreshSessions();
    await press(w, "b");
    const frame = w.t.captureCharFrame();
    expect(frame).toContain("Background sessions");
    expect(frame).toMatch(/tools +python3/);
    expect(frame).toContain("enter view");
    expect(frame).toContain("x end");
    expect(frame).toContain("esc close");
    await press(w, "b");
    expect(w.app.palette).toBeUndefined();
    await press(w, "b");
    w.t.mockInput.pressEscape();
    await pause();
    expect(w.app.palette).toBeUndefined();
  } finally {
    await w.dispose();
  }
});

test("x in the background list asks first, and esc keeps the session", async () => {
  const w = await withBackground(["tools"]);
  const finished: string[] = [];
  w.app.backend.end = async (ref) => {
    finished.push(ref.name);
    return "";
  };
  try {
    await press(w, "b");
    await press(w, "x");
    expect(w.t.captureCharFrame()).toContain("end tools?");
    expect(finished).toEqual([]);
    w.t.mockInput.pressEscape();
    await pause();
    await w.t.renderOnce();
    expect(finished).toEqual([]);
    expect(w.app.ending).toBeUndefined();
    expect(w.app.palette).toBeDefined();
    expect(w.t.captureCharFrame()).not.toContain("end tools?");
    await press(w, "x");
    w.t.mockInput.pressEnter();
    for (let i = 0; i < 50 && w.app.ending; i++) await pause(5);
    expect(finished).toEqual(["tools"]);
  } finally {
    await w.dispose();
  }
});

test("x ends the selected session of the background list", async () => {
  const w = await withBackground(["tools", "setup"]);
  const finished: string[] = [];
  w.app.backend.end = async (ref) => {
    finished.push(ref.name);
    return "";
  };
  try {
    await press(w, "b");
    const names = w.app.filtered.map((item) => item.label);
    expect(names).toHaveLength(2);
    w.t.mockInput.pressArrow("down");
    await pause();
    await press(w, "x");
    expect(w.t.captureCharFrame()).toContain(`end ${names[1]}?`);
    w.t.mockInput.pressEnter();
    for (let i = 0; i < 50 && w.app.ending; i++) await pause(5);
    expect(finished).toEqual([names[1]]);
  } finally {
    await w.dispose();
  }
});

test("the list shows that no background session is left", async () => {
  const w = await withBackground(["tools"]);
  try {
    await press(w, "b");
    w.snapshot.current = sorted([]);
    await w.app.refreshSessions();
    await w.t.renderOnce();
    expect(w.t.captureCharFrame()).toContain("No background sessions");
  } finally {
    await w.dispose();
  }
});

test("the search reaches a background session", async () => {
  const w = await withBackground(["tools"]);
  try {
    expect(w.app.searchItems().sessions.map((s) => s.label)).toContain("tools");
  } finally {
    await w.dispose();
  }
});

test("an agent that a program started stays with the sessions", async () => {
  const w = await workspace();
  w.snapshot.current = landingSessions.map((s) => ({
    ...s,
    managed: false,
    activity: [{ pane: "%1", dead: false, command: "claude", screen: "a" }],
  }));
  try {
    await w.app.refreshSessions();
    await w.t.renderOnce();
    expect(w.t.captureCharFrame()).not.toMatch(COUNT);
  } finally {
    await w.dispose();
  }
});

test("a helper without the mark keeps every session in the list", async () => {
  const w = await workspace();
  try {
    expect(w.t.captureCharFrame()).not.toMatch(COUNT);
  } finally {
    await w.dispose();
  }
});

test("a background session opens view only, and keeps a row while its view is open", async () => {
  const w = await withBackground(["tools"]);
  const commands: string[][] = [];
  const view = w.app.backend.viewCommand.bind(w.app.backend);
  w.app.backend.viewCommand = (ref) => {
    commands.push(view(ref));
    return ["/bin/sh", "-c", "read x; exit 0"];
  };
  try {
    await press(w, "b");
    w.t.mockInput.pressEnter();
    for (let i = 0; i < 50 && !w.app.shells.length; i++) await pause(5);
    for (let i = 0; i < 50 && w.app.remotePending.size; i++) await pause(20);
    await pause();
    await w.t.renderOnce();
    expect(commands).toHaveLength(1);
    expect(commands[0].slice(1, 3)).toEqual(["view", "tools"]);
    expect(w.t.captureCharFrame()).toContain("view only");
    expect(w.app.sessionRows().map((r) => r.name)).toContain("tools");
    expect(w.row("tools")).toContain("tools");
    w.app.detachPane();
    w.app.shells[0].adapter.closeTransport();
    await ended(w);
    await w.t.renderOnce();
    expect(w.app.sessionRows().map((r) => r.name)).not.toContain("tools");
    expect(w.app.footerContext().hints.map((h) => h.label)).toContain(
      "1 background",
    );
  } finally {
    await w.dispose();
  }
});

test("the output glyph throbs in colour, and reduced motion keeps it still", async () => {
  const w = await workspace();
  try {
    const colours = async () => {
      const seen = new Set<string>();
      for (let i = 0; i < 5; i++) {
        w.app.updateActivity();
        const glyph = w.app.listGlyphs.find((g) => g.state === "output")!;
        seen.add(String(glyph.text.fg));
        await pause(330);
      }
      return seen.size;
    };
    expect(await colours()).toBeGreaterThan(1);
    w.app.animate = false;
    expect(await colours()).toBe(1);
  } finally {
    await w.dispose();
  }
}, 10000);

test("focus mode gives the terminal the full width and shows the other sessions in the top bar", async () => {
  const w = await workspace();
  try {
    await w.attach("web-lead");
    const shell = w.app.shells[0];
    const sizes: number[] = [];
    const resize = shell.adapter.resize.bind(shell.adapter);
    shell.adapter.resize = (cols, rows) => {
      sizes.push(cols);
      resize(cols, rows);
    };
    const narrow = shell.terminal.width;
    // Inside a terminal, the search reaches Focus.
    const searchFocus = async () => {
      w.t.mockInput.pressKey("k", { ctrl: true });
      await pause();
      await w.t.mockInput.typeText("focus");
      await pause();
      expect(w.app.filtered.map((a) => a.label)).toEqual(["Focus"]);
      w.t.mockInput.pressEnter();
      await pause();
      await w.t.renderOnce();
      await w.t.renderOnce();
    };
    await searchFocus();
    expect(w.app.focusMode).toBe(true);
    expect(w.app.sessionList.visible).toBe(false);
    expect(shell.terminal.focused).toBe(true);
    expect(shell.terminal.width).toBeGreaterThan(narrow + 30);
    expect(sizes.at(-1)).toBe(shell.terminal.width);
    // The strip stands at the right end of the navigation row and names only who needs you.
    expect(w.frame()[2]).toMatch(/Workspace {2}Health {4,}◈ coder-lead {0,4}$/);
    await searchFocus();
    expect(w.app.focusMode).toBe(false);
    expect(w.app.sessionList.visible).toBe(true);
    expect(shell.terminal.focused).toBe(true);
    expect(shell.terminal.width).toBe(narrow);
    expect(sizes.at(-1)).toBe(narrow);
    expect(w.frame()[2].trim()).toBe("Workspace  Health");
    // Outside a terminal, z turns focus mode on and off.
    w.app.focusSessions();
    await w.t.mockInput.typeText("z");
    await pause();
    expect(w.app.focusMode).toBe(true);
    expect(shell.terminal.focused).toBe(true);
    // The Workspace item brings the list back over the full width; z restores the sidebar.
    w.app.focusSessions();
    await w.t.renderOnce();
    expect(w.app.sessionList.visible).toBe(true);
    expect(w.app.shellPane.visible).toBe(false);
    await w.t.mockInput.typeText("z");
    await pause();
    await w.t.renderOnce();
    expect(w.app.focusMode).toBe(false);
    expect(w.app.sessionList.visible).toBe(true);
    expect(w.app.shellPane.visible).toBe(true);
  } finally {
    await w.dispose();
  }
});

test("× on the title of a session's view asks to end the session, as × on its row does", async () => {
  const w = await workspace();
  try {
    await w.attach("web-lead");
    const title = w.app.shells[0].title;
    await w.t.mockMouse.moveTo(title.x + 1, title.y);
    await w.t.renderOnce();
    const line = w.frame()[title.y];
    const close = line.lastIndexOf("×");
    expect(close).toBeGreaterThan(title.x);
    await w.t.mockMouse.click(close, title.y);
    await w.t.renderOnce();
    expect(w.app.ending?.ref.name).toBe("web-lead");
    expect(w.app.confirm).toBeUndefined();
  } finally {
    await w.dispose();
  }
});

test("an attach starts its transport in the home folder", async () => {
  const w = await workspace();
  const { homedir } = await import("node:os");
  const { realpathSync } = await import("node:fs");
  w.transports.setup = ["/bin/sh", "-c", "pwd -P; sleep 5"];
  try {
    await w.attach("setup");
    for (let i = 0; i < 50; i++) {
      await w.t.renderOnce();
      if (w.t.captureCharFrame().includes(realpathSync(homedir()))) break;
      await pause(20);
    }
    expect(w.t.captureCharFrame()).toContain(realpathSync(homedir()));
  } finally {
    await w.dispose();
  }
});

test("the terminal tab names the session in the pane, and says tokiwa with none", async () => {
  const w = await workspace();
  const titles: string[] = [];
  w.app.renderer.setTerminalTitle = (title: string) => void titles.push(title);
  try {
    w.app.updateActivity();
    expect(titles.at(-1) ?? "tokiwa").toBe("tokiwa");
    await w.attach("web-lead");
    w.app.updateActivity();
    expect(titles.at(-1)).toBe("web-lead · tokiwa");
    await w.attach("setup");
    w.app.updateActivity();
    expect(titles.at(-1)).toBe("setup · tokiwa");
    // A redraw with no change writes no new title.
    const count = titles.length;
    w.app.updateActivity();
    w.app.updateActivity();
    expect(titles).toHaveLength(count);
    for (const shell of [...w.app.shells]) w.app.discardView(shell);
    w.app.updateActivity();
    expect(titles.at(-1)).toBe("tokiwa");
    // On exit the app hands the title back to the terminal.
    w.app.cleanup();
    expect(titles.at(-1)).toBe("");
  } finally {
    await w.dispose();
  }
});

test("a bell from before a new turn does not make a working agent need you", async () => {
  const w = await workspace();
  const working = (state: string): SessionRef[] =>
    withBell("coder-lead", true).map((s) =>
      s.name === "coder-lead" ? { ...s, agent: { state, at: 1767000100 } } : s,
    );
  try {
    w.snapshot.current = working("working");
    await w.app.refreshSessions();
    await w.t.renderOnce();
    expect(w.row("coder-lead")).not.toContain("needs you");
    expect(w.row("coder-lead")).toContain("working");
    // The turn ends: the bell counts again.
    w.snapshot.current = working("idle");
    await w.app.refreshSessions();
    await w.t.renderOnce();
    expect(w.row("coder-lead")).toMatch(/◈ coder-lead +needs you/);
  } finally {
    await w.dispose();
  }
});

test("after an attach, the row shows the agent's current word", async () => {
  const w = await workspace();
  try {
    // The agent started a turn after the last read.
    w.snapshot.current = landingSessions.map((s) =>
      s.name === "web-lead" ? { ...s, agent: { state: "working", at: 1767000200 } } : s,
    );
    await w.attach("web-lead");
    for (let i = 0; i < 50 && !w.row("web-lead").includes("working"); i++) await pause(10);
    await w.t.renderOnce();
    expect(w.row("web-lead")).toContain("working");
  } finally {
    await w.dispose();
  }
});

test("a frozen agent that reported working does not hide its bell", async () => {
  const w = await workspace();
  try {
    w.snapshot.current = withBell("coder-lead", true).map((s) =>
      s.name === "coder-lead" ? { ...s, frozen: true, agent: { state: "working", at: 1767000100 } } : s,
    );
    await w.app.refreshSessions();
    await w.t.renderOnce();
    expect(w.row("coder-lead")).toContain("needs you");
  } finally {
    await w.dispose();
  }
});
