import { test, expect } from "bun:test";
import { createTestRenderer } from "@opentui/core/testing";
import { App } from "./app";
import { BackendClient, healthSample } from "./backend";
import { landingSessions } from "./landing-fixture";
import { fixtureSample, fixtureSpend } from "./health-fixture";

const EXPIRED =
  "Launcher --snapshot exited 1: Tokiwa: AWS authentication failed. Run aws sso login --profile work.";
const pause = (ms = 60) => Bun.sleep(ms);

async function open(message: string | undefined, login = "exit 0") {
  const t = await createTestRenderer({ width: 100, height: 30 });
  const state = { message, commands: [] as string[][] };
  const backend = new BackendClient("/fixture/tokiwa", async (args) => {
    state.commands.push(args);
    if (state.message) throw new Error(state.message);
    return JSON.stringify({ sessions: landingSessions });
  });
  backend.loginCommand = () => ["/bin/sh", "-c", login];
  const app = new App(t.renderer, { backend });
  await pause();
  await t.renderOnce();
  return { t, app, state };
}
async function until(check: () => boolean) {
  for (let i = 0; i < 100 && !check(); i++) await pause(20);
  expect(check()).toBe(true);
}
async function close(t: { dispose(): Promise<void> | void }, app: App) {
  const children = app.shells.map((s) => s.child.exited);
  await t.dispose();
  await Promise.all(children);
}

test("an expired sign-in offers the sign-in key in the list, the pane and the footer, not in the band", async () => {
  const { t, app } = await open(EXPIRED);
  try {
    const frame = t.captureCharFrame();
    expect(frame).toContain("▲ AWS sign-in expired");
    expect(frame).not.toContain("l sign in · e details");
    expect(frame.split("\n").filter((l) => l.trim()).at(-1)!).toContain("l sign in");
    expect(frame).toContain("l signs in");
    expect(frame).toContain("l signs in · t opens a temp shell");
    expect(frame).not.toContain("Sessions not available");
  } finally {
    await close(t, app);
  }
});

test("another read failure keeps its message, and the sign-in key does nothing", async () => {
  const { t, app } = await open("Launcher --snapshot exited 255: timeout");
  try {
    expect(t.captureCharFrame()).toContain("▲ Sessions read failed: timeout");
    await t.mockInput.typeText("l");
    await pause();
    expect(app.shells).toHaveLength(0);
  } finally {
    await close(t, app);
  }
});

test("the sign-in runs in a view that closes after success, and the sessions return", async () => {
  const { t, app, state } = await open(EXPIRED, "sleep 0.3");
  try {
    await t.mockInput.typeText("l");
    await pause();
    expect(app.shells.map((s) => s.name)).toEqual(["aws-sign-in"]);
    expect(app.shells[0].terminal.focused).toBe(true);
    await t.renderOnce();
    expect(t.captureCharFrame()).toContain("Signing in…");
    state.message = undefined;
    await until(() => app.shells.length === 0 && !app.sources.sessions.failure);
    await t.renderOnce();
    const frame = t.captureCharFrame();
    expect(frame).toContain("web-lead");
    expect(frame).not.toContain("sign-in expired");
  } finally {
    await close(t, app);
  }
});

test("a failed sign-in keeps its view, and the key starts it again", async () => {
  const { t, app } = await open(EXPIRED, "echo denied; exit 1");
  try {
    await t.mockInput.typeText("l");
    await until(() => app.shells[0]?.exited === true);
    await pause();
    expect(app.shells).toHaveLength(1);
    await t.renderOnce();
    expect(t.captureCharFrame()).toContain("denied");
    expect(t.captureCharFrame()).toContain("▲ AWS sign-in expired");
    expect(t.captureCharFrame()).toContain("e details");
    const first = app.shells[0];
    await t.mockInput.typeText("l");
    await pause();
    expect(app.shells).toHaveLength(1);
    expect(app.shells[0]).not.toBe(first);
  } finally {
    await close(t, app);
  }
});

test("a list that has sessions also offers the sign-in when a read expires", async () => {
  const { t, app, state } = await open(undefined);
  try {
    expect(t.captureCharFrame()).not.toContain("sign-in expired");
    state.message = EXPIRED;
    await app.refreshSessions();
    await t.renderOnce();
    const frame = t.captureCharFrame();
    expect(frame).toContain("▲ AWS sign-in expired");
    expect(frame).toContain("web-lead");
    expect(frame).not.toContain("Last read failed");
  } finally {
    await close(t, app);
  }
});

test("with four views open the sign-in asks to close one", async () => {
  const { t, app } = await open(EXPIRED);
  try {
    for (let i = 0; i < 4; i++) app.startShell(`shell-${i}`, false);
    await app.focusSessions();
    await t.mockInput.typeText("l");
    await pause();
    await t.renderOnce();
    expect(app.shells).toHaveLength(4);
    expect(t.captureCharFrame()).toContain("Close a terminal view");
  } finally {
    await close(t, app);
  }
});

/** An app with Health and spend that the test can fail, hold and count. */
async function openWithHealth() {
  const t = await createTestRenderer({ width: 100, height: 30 });
  const state = {
    message: undefined as string | undefined,
    hold: undefined as Promise<void> | undefined,
    commands: [] as string[][],
    spends: 0,
  };
  const backend = new BackendClient("/fixture/tokiwa", async (args) => {
    state.commands.push(args);
    if (state.message) throw new Error(state.message);
    if (args[0] === "health") {
      await state.hold;
      return JSON.stringify({ ...fixtureSample, sampled_at: Date.now() / 1000 });
    }
    return JSON.stringify({ sessions: landingSessions });
  });
  backend.loginCommand = () => ["/bin/sh", "-c", "exit 0"];
  backend.spend = async () => {
    state.spends++;
    if (state.message) throw new Error(state.message);
    return fixtureSpend;
  };
  const app = new App(t.renderer, { backend });
  await pause();
  await app.sampleHealth();
  clearTimeout(app.sampleTimer);
  await t.renderOnce();
  return { t, app, state };
}

test("after a sign-in, every source is read again and each stays last known until it succeeds", async () => {
  const { t, app, state } = await openWithHealth();
  try {
    await pause(5);
    state.message = EXPIRED;
    // The spend read is due, so that it fails with the others and is `last known`.
    app.spendAt = 0;
    await app.refreshSessions();
    await app.sampleHealth();
    clearTimeout(app.sampleTimer);
    expect(app.currentError()?.kind).toBe("signed-out");
    state.message = undefined;
    let release = () => {};
    state.hold = new Promise<void>((resolve) => (release = resolve));
    const spends = state.spends;
    await t.mockInput.typeText("l");
    await until(() => !app.currentError());
    await t.renderOnce();
    expect(t.captureCharFrame()).not.toContain("sign-in expired");
    const now = app.now();
    expect(app.sources.sessions.freshness(now)).toBe("live");
    expect(app.sources.health.freshness(now)).toBe("last-known");
    release();
    await until(() => app.sources.health.freshness(app.now()) === "live");
    await until(() => state.spends > spends);
    clearTimeout(app.sampleTimer);
  } finally {
    await close(t, app);
  }
});

test("a recovery clears a notice about the cause", async () => {
  const { t, app, state } = await openWithHealth();
  try {
    await pause(5);
    state.message = EXPIRED;
    await app.refreshSessions();
    await app.attachRemote("worker-c");
    expect(app.footerNotice?.text).toContain("AWS sign-in expired");
    state.message = undefined;
    await t.mockInput.typeText("l");
    await until(() => !!app.footerNotice === false);
    expect(app.footerNotice).toBeUndefined();
    clearTimeout(app.sampleTimer);
  } finally {
    await close(t, app);
  }
});

/** The cell of `text` in the frame: its column and its row. */
function cell(frame: string, text: string) {
  const rows = frame.split("\n");
  const y = rows.findIndex((row) => row.includes(text));
  expect(y).toBeGreaterThanOrEqual(0);
  return { x: rows[y].indexOf(text), y };
}

test("while a terminal view has the focus, the footer offers ctrl+k l, and a click on it signs in", async () => {
  const { t, app } = await open(EXPIRED, "sleep 0.3");
  try {
    app.startShell("shell-0");
    app.focusPaneOf("shell-0");
    await pause();
    await t.renderOnce();
    expect(app.shells[0].terminal.focused).toBe(true);
    const frame = t.captureCharFrame();
    expect(frame.split("\n")[2]).not.toContain("sign in");
    // A focused terminal's footer names the label first.
    const at = cell(frame, "sign in ctrl+k l");
    expect(at.y).toBeGreaterThan(frame.split("\n").length - 4);
    await t.mockMouse.click(at.x + 2, at.y);
    await pause();
    expect(app.shells.map((s) => s.name)).toContain("aws-sign-in");
  } finally {
    await close(t, app);
  }
});

test("ctrl+k then l signs in while the sign-in has expired", async () => {
  const { t, app } = await open(EXPIRED, "sleep 0.3");
  try {
    app.startShell("shell-0");
    app.focusPaneOf("shell-0");
    await pause();
    await t.renderOnce();
    t.mockInput.pressKey("k", { ctrl: true });
    await pause();
    await t.mockInput.typeText("l");
    await pause();
    expect(app.shells.map((s) => s.name)).toContain("aws-sign-in");
  } finally {
    await close(t, app);
  }
});

test("while the sign-in runs, the footer says show sign-in", async () => {
  const { t, app } = await open(EXPIRED, "sleep 0.5");
  try {
    await t.mockInput.typeText("l");
    await pause();
    await t.renderOnce();
    expect(app.signingIn()).toBe(true);
    expect(t.captureCharFrame()).toContain("show sign-in");
  } finally {
    await close(t, app);
  }
});

test("without a failure, ctrl+k then l starts a search", async () => {
  const { t, app } = await open(undefined);
  try {
    t.mockInput.pressKey("k", { ctrl: true });
    await pause();
    await t.mockInput.typeText("l");
    await pause();
    expect(app.search?.value).toBe("l");
    expect(app.shells.map((s) => s.name)).not.toContain("aws-sign-in");
  } finally {
    await close(t, app);
  }
});

test("a click on the details hint of the band opens the details and does not sign in", async () => {
  const { t, app } = await open(EXPIRED);
  try {
    const frame = t.captureCharFrame();
    const at = cell(frame, "e details");
    await t.mockMouse.click(at.x + 2, at.y);
    await pause();
    await t.renderOnce();
    expect(app.detailsOpen).toBe(true);
    expect(app.shells).toHaveLength(0);
  } finally {
    await close(t, app);
  }
});

/** An app whose reads fail with EXPIRED until the test opens the gate; then they succeed or fail as state says. */
async function openGated() {
  const t = await createTestRenderer({ width: 100, height: 30 });
  let release = () => {};
  const state = {
    message: EXPIRED as string | undefined,
    gate: undefined as Promise<void> | undefined,
  };
  const backend = new BackendClient("/fixture/tokiwa", async () => {
    if (state.gate) await state.gate;
    if (state.message) throw new Error(state.message);
    return JSON.stringify({ sessions: landingSessions });
  });
  backend.loginCommand = () => ["/bin/sh", "-c", "exit 0"];
  const app = new App(t.renderer, { backend });
  await pause();
  await t.renderOnce();
  const hold = () => {
    state.gate = new Promise((resolve) => (release = () => resolve()));
  };
  return { t, app, state, hold, open: () => release() };
}

test("after a sign-in the band says Refreshing… until a fresh read succeeds", async () => {
  const { t, app, state, hold, open } = await openGated();
  try {
    hold();
    state.message = undefined;
    app.signIn();
    for (let i = 0; i < 100 && app.shells.length; i++) await pause(20);
    await t.renderOnce();
    expect(t.captureCharFrame()).toContain("▲ Refreshing…");
    expect(t.captureCharFrame()).not.toContain("▲ AWS sign-in expired");
    open();
    for (let i = 0; i < 100 && app.currentError(); i++) await pause(20);
    await t.renderOnce();
    const frame = t.captureCharFrame();
    expect(frame).not.toContain("Refreshing…");
    expect(frame).not.toContain("sign-in expired");
  } finally {
    open();
    await close(t, app);
  }
});

test("a failed refresh after a sign-in keeps the last known state and says so", async () => {
  const { t, app, state, hold, open } = await openGated();
  try {
    hold();
    app.signIn();
    for (let i = 0; i < 100 && app.shells.length; i++) await pause(20);
    await t.renderOnce();
    expect(t.captureCharFrame()).toContain("▲ Refreshing…");
    open();  // the reads still fail with EXPIRED
    for (let i = 0; i < 100 && t.captureCharFrame().includes("Refreshing…"); i++) {
      await pause(20);
      await t.renderOnce();
    }
    const frame = t.captureCharFrame();
    expect(frame).toContain("▲ AWS sign-in expired");
    expect(frame).toContain("The refresh after sign-in failed.");
  } finally {
    open();
    await close(t, app);
  }
});

/** An app whose reads each decide at their start whether they fail, then wait for the gate. */
async function openTimed(login = "exit 0") {
  const t = await createTestRenderer({ width: 100, height: 30 });
  let release = () => {};
  const state = {
    error: EXPIRED as string | undefined,
    gate: undefined as Promise<void> | undefined,
  };
  const backend = new BackendClient("/fixture/tokiwa", async () => {
    const error = state.error;
    if (state.gate) await state.gate;
    if (error) throw new Error(error);
    return JSON.stringify({ sessions: landingSessions });
  });
  backend.loginCommand = () => ["/bin/sh", "-c", login];
  backend.health = async () => {
    const error = state.error;
    if (state.gate) await state.gate;
    if (error) throw new Error(error);
    return healthSample({ ...fixtureSample, sampled_at: Date.now() / 1000 });
  };
  const app = new App(t.renderer, { backend });
  await pause();
  await t.renderOnce();
  const hold = () => {
    state.gate = new Promise((resolve) => (release = () => resolve()));
  };
  return { t, app, state, hold, open: () => release() };
}

test("a read that started before the sign-in finished does not count as a failed refresh", async () => {
  const { t, app, state, hold, open } = await openTimed();
  try {
    hold();
    const early = app.refreshSessions();  // starts with the old, expired sign-in
    await pause();
    state.error = undefined;  // reads that start from now on see the new sign-in
    app.signIn();
    for (let i = 0; i < 100 && app.shells.length; i++) await pause(20);
    const seen: (string | undefined)[] = [];
    const record = app.readFailed.bind(app);
    app.readFailed = (...args: Parameters<typeof record>) => {
      const failure = record(...args);
      seen.push(app.afterSignIn);
      return failure;
    };
    open();
    await early;
    for (let i = 0; i < 100 && app.currentError(); i++) await pause(20);
    expect(seen.length).toBeGreaterThan(0);  // the early read did fail
    expect(seen).not.toContain("failed");
    expect(app.currentError()).toBeUndefined();
  } finally {
    open();
    await close(t, app);
  }
});

test("a failed refresh that finds another problem shows that problem's own guidance", async () => {
  const { t, app, state, hold, open } = await openTimed();
  try {
    hold();
    state.error = "The host is stopped. No restart was requested.";
    app.signIn();
    for (let i = 0; i < 100 && app.shells.length; i++) await pause(20);
    open();
    for (let i = 0; i < 100 && app.currentError()?.kind !== "stopped"; i++) await pause(20);
    await pause();
    await t.renderOnce();
    const frame = t.captureCharFrame();
    expect(frame).toContain("▲ The workstation is stopped");
    expect(frame).toContain("Start it in AWS, then press u.");
    expect(frame).not.toContain("The refresh after sign-in failed.");
  } finally {
    open();
    await close(t, app);
  }
});

test("a sign-in that fails never shows Refreshing…", async () => {
  const { t, app } = await openTimed("exit 1");
  try {
    app.signIn();
    for (let i = 0; i < 100 && !app.shells[0]?.exited; i++) await pause(20);
    await pause();
    await t.renderOnce();
    expect(app.afterSignIn).toBeUndefined();
    expect(t.captureCharFrame()).not.toContain("Refreshing…");
  } finally {
    await close(t, app);
  }
});

test("a refused sign-in keeps the running refresh", async () => {
  const { t, app, hold, open } = await openTimed();
  try {
    hold();
    app.signIn();
    for (let i = 0; i < 100 && app.shells.length; i++) await pause(20);
    expect(app.afterSignIn).toBe("refreshing");
    for (let i = 0; i < 4; i++) app.startShell(`shell-${i}`, false);
    app.signIn();  // refused: four views are open
    expect(app.afterSignIn).toBe("refreshing");
  } finally {
    open();
    await close(t, app);
  }
});
