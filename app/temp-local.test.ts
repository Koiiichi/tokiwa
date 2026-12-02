import { test, expect } from "bun:test";
import { createTestRenderer } from "@opentui/core/testing";
import { App } from "./app";
import { foregroundProgram } from "./pty";

const pause = (ms = 60) => Bun.sleep(ms);

/** An app with a local temp shell in the pane and a regular local shell beside it in the list. */
async function open() {
  const t = await createTestRenderer({ width: 100, height: 30 });
  const app = new App(t.renderer, { spawn: false });
  let quit = 0;
  app.close = () => void quit++;
  const other = app.startShell("shell-1", false, "/tmp")!;
  app.startTempLocal();
  const temp = app.shells[app.active];
  await t.renderOnce();
  const finish = async () => {
    const children = app.shells.map((s) => s.child.exited);
    await t.dispose();
    await Promise.all(children);
  };
  /** Type a command in the temp shell and wait until the shell has a child process. */
  const run = async (command: string) => {
    await pause(200);
    temp.adapter.write(`${command}\r`);
    for (let i = 0; i < 150 && !childOf(temp.child.pid); i++) await pause(20);
    expect(childOf(temp.child.pid)).toBe(true);
  };
  const switchAway = async () => {
    const row = app.sessionRows().find((r) => r.shell === other)!;
    app.openRow(row, "keyboard");
    await pause();
    await t.renderOnce();
  };
  return { t, app, temp, other, finish, run, switchAway, quits: () => quit };
}
const childOf = (pid: number) =>
  Bun.spawnSync(["pgrep", "-P", String(pid)]).exitCode === 0;

test("switching away from an idle local temp shell ends it and leaves no row", async () => {
  const p = await open();
  try {
    await pause(200);
    await p.switchAway();
    expect(p.app.shells).not.toContain(p.temp);
    expect(p.app.sessionRows().map((r) => r.name)).toEqual(["shell-1"]);
    expect(p.app.shells[p.app.active]).toBe(p.other);
    expect(p.t.captureCharFrame()).toContain("ended temp-1");
  } finally {
    await p.finish();
  }
});

test("switching away while a program runs asks; esc stays in the pane", async () => {
  const p = await open();
  try {
    await p.run("sleep 30");
    await p.switchAway();
    expect(p.t.captureCharFrame()).toContain("end temp-1? a program runs");
    expect(p.t.captureCharFrame()).toContain("esc stays");
    expect(p.app.shells[p.app.active]).toBe(p.temp);
    p.t.mockInput.pressEscape();
    await pause();
    expect(p.app.shells).toContain(p.temp);
    expect(p.app.shells[p.app.active]).toBe(p.temp);
    expect(foregroundProgram(p.temp.child.pid)).toBe("sleep");
  } finally {
    await p.finish();
  }
});

test("enter ends the temp shell and completes the switch", async () => {
  const p = await open();
  try {
    await p.run("sleep 30");
    await p.switchAway();
    p.t.mockInput.pressEnter();
    await pause();
    expect(p.app.shells).not.toContain(p.temp);
    expect(p.app.shells[p.app.active]).toBe(p.other);
  } finally {
    await p.finish();
  }
});

test("a background job counts as a running program", async () => {
  const p = await open();
  try {
    await p.run("sleep 30 &");
    expect(foregroundProgram(p.temp.child.pid)).toBeUndefined();
    await p.switchAway();
    expect(p.t.captureCharFrame()).toContain("end temp-1? a program runs");
    expect(p.app.shells[p.app.active]).toBe(p.temp);
  } finally {
    await p.finish();
  }
});

test("exit in a temp shell removes its row", async () => {
  const p = await open();
  try {
    await pause(200);
    p.temp.adapter.write("exit\r");
    for (let i = 0; i < 100 && p.app.shells.includes(p.temp); i++) await pause(20);
    expect(p.app.shells).not.toContain(p.temp);
  } finally {
    await p.finish();
  }
});

test("Health, the sheet, the search and the list do not leave a temp shell", async () => {
  const p = await open();
  try {
    await pause(200);
    p.app.show("health");
    p.app.layoutPanes();
    p.app.openSheet();
    p.app.layoutPanes();
    p.t.mockInput.pressEscape();
    p.t.mockInput.pressKey("k", { ctrl: true });
    await pause();
    p.t.mockInput.pressEscape();
    p.app.focusSessions();
    await pause();
    expect(p.app.shells).toContain(p.temp);
    expect(p.app.shells[p.app.active]).toBe(p.temp);
  } finally {
    await p.finish();
  }
});

test("p keeps a local temp shell as a regular local shell", async () => {
  const p = await open();
  try {
    await pause(200);
    p.app.focusSessions();
    p.app.listSelection = p.app.sessionRows().findIndex((r) => r.shell === p.temp);
    await p.t.renderOnce();
    await p.t.mockInput.typeText("p");
    await pause();
    expect(p.temp.temp).toBeFalsy();
    expect(p.t.captureCharFrame()).toContain("kept temp-1");
    await p.switchAway();
    expect(p.app.shells).toContain(p.temp);
  } finally {
    await p.finish();
  }
});

test("q asks for a local temp shell with a background job", async () => {
  const p = await open();
  try {
    await p.run("sleep 30 &");
    p.app.askQuit();
    await p.t.renderOnce();
    expect(p.t.captureCharFrame()).toContain("quit?");
    expect(p.quits()).toBe(0);
  } finally {
    await p.finish();
  }
});

test("a hidden local temp shell that skipped the question stays when busy and ends when idle", async () => {
  const p = await open();
  try {
    await p.run("sleep 30");
    p.app.active = p.app.shells.indexOf(p.other);
    p.app.layoutPanes();
    await pause();
    await p.t.renderOnce();
    expect(p.app.shells).toContain(p.temp);
    expect(p.t.captureCharFrame()).toContain("temp-1 kept · a program runs · x ends");
    p.app.startTempLocal();
    const idle = p.app.shells[p.app.active];
    await pause(200);
    p.app.active = p.app.shells.indexOf(p.other);
    p.app.layoutPanes();
    await pause();
    expect(p.app.shells).not.toContain(idle);
  } finally {
    await p.finish();
  }
});

test("x on a local temp shell with a background job asks first", async () => {
  const p = await open();
  try {
    await p.run("sleep 30 &");
    p.app.askClose(p.temp);
    await p.t.renderOnce();
    expect(p.app.closing?.shell).toBe(p.temp);
    expect(p.app.shells).toContain(p.temp);
  } finally {
    await p.finish();
  }
});

test("c on a busy local temp child asks first", async () => {
  const p = await open();
  try {
    await p.app.shellHere();
    const child = p.app.shells[p.app.active];
    await pause(200);
    child.adapter.write("sleep 30 &\r");
    for (let i = 0; i < 150 && !childOf(child.child.pid); i++) await pause(20);
    p.app.closeAuxiliary();
    await pause();
    expect(p.app.shells).toContain(child);
    expect(p.app.closing?.shell).toBe(child);
  } finally {
    await p.finish();
  }
});

test("ending a local temp shell with x also ends its idle temp child", async () => {
  const p = await open();
  try {
    await p.app.shellHere();
    const child = p.app.shells[p.app.active];
    await pause(200);
    p.app.askClose(p.temp);
    await pause();
    expect(p.app.shells).not.toContain(p.temp);
    expect(p.app.shells).not.toContain(child);
  } finally {
    await p.finish();
  }
});

test("a program that replaced the shell with exec counts as running", async () => {
  const p = await open();
  try {
    await pause(200);
    p.temp.adapter.write("exec sleep 30\r");
    for (let i = 0; i < 150 && !/sleep/.test(Bun.spawnSync(["ps", "-o", "comm=", "-p", String(p.temp.child.pid)]).stdout.toString()); i++)
      await pause(20);
    await p.switchAway();
    expect(p.t.captureCharFrame()).toContain("end temp-1? a program runs");
    expect(p.app.shells[p.app.active]).toBe(p.temp);
  } finally {
    await p.finish();
  }
});

test("enter on the close-pane question keeps the temp source in the pane", async () => {
  const p = await open();
  try {
    await p.app.shellHere();
    const child = p.app.shells[p.app.active];
    await pause(200);
    child.adapter.write("sleep 30 &\r");
    for (let i = 0; i < 150 && !childOf(child.child.pid); i++) await pause(20);
    expect(childOf(child.child.pid)).toBe(true);
    p.app.closeAuxiliary();
    await pause();
    // The question holds the close: the child stays until enter.
    expect(p.app.closing?.shell).toBe(child);
    expect(p.app.shells).toContain(child);
    p.t.mockInput.pressEnter();
    await pause(100);
    expect(p.app.shells).not.toContain(child);
    expect(p.app.shells).toContain(p.temp);
    expect(p.app.shells[p.app.active]).toBe(p.temp);
  } finally {
    await p.finish();
  }
});
