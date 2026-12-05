import { expect, test } from "bun:test";
import { createTestRenderer } from "@opentui/core/testing";
import { App } from "./app";
import { BackendClient } from "./backend";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** A fake launcher: a snapshot with nested projects and a child shell, and every call recorded. */
async function projects(options: { probe?: () => Promise<number>; orderFile?: string } = {}) {
  const s = (name: string, project: string, id: number, parent = "") => ({
    name,
    project,
    cwd: `/w/${name}`,
    clients: 0,
    identity: `1:$${id}:1`,
    parent,
    activity: [],
  });
  const calls: string[][] = [];
  const snapshot = {
    sessions: [
      s("claude-a", "studio/api", 1),
      s("shell-1", "studio/api", 2, "$1"),
      s("notes", "inbox", 3),
    ],
    projects: {
      "studio/api": { dir: "/w/api" },
      archive: { dir: "/w/archive" },
    },
  };
  const backend = new BackendClient("/fixture/tokiwa", async (args) => {
    calls.push(args);
    return args[0] === "--snapshot" ? JSON.stringify(snapshot) : "ok";
  });
  const t = await createTestRenderer({ width: 120, height: 30 });
  const app = new App(t.renderer, {
    spawn: false,
    backend,
    healthConfig: "/nonexistent/health.json",
    ...options,
  });
  app.animate = false;
  app.attachRemote = async () => {};
  await app.refreshSessions();
  app.focusSessions();
  await t.renderOnce();
  const lines = () => t.captureCharFrame().split("\n");
  const at = (label: string) => {
    const y = lines().findIndex((l) => l.includes(label));
    return { x: lines()[y].indexOf(label), y };
  };
  const type = async (text: string) => {
    await t.mockInput.typeText(text);
    t.mockInput.pressEnter();
    for (let i = 0; i < 50 && app.confirm; i++) await Bun.sleep(10);
    // The operation reads the sessions again and redraws the list; let that land.
    await Bun.sleep(30);
    await t.renderOnce();
  };
  return {
    t,
    app,
    calls,
    at,
    lines,
    type,
    launched: () => calls.filter((c) => c[0] !== "--snapshot"),
  };
}

test("the list nests projects and child shells, and keeps an empty saved project", async () => {
  const p = await projects();
  try {
    const list = p.lines().map((l) => l.slice(0, 34).trimEnd());
    const shown = list.slice(list.findIndex((l) => l.includes("archive")));
    // A blank line parts a title from its first session row; a subproject title follows at once.
    expect(shown.slice(0, 11)).toEqual([
      "  archive",
      "",
      "  inbox",
      "",
      "  ›   notes",
      "",
      "  studio",
      "    api",
      "",
      "        claude-a",
      "      └   shell-1",
    ]);
  } finally {
    await p.t.dispose();
  }
});

test("+ on a project title starts a named session in its folder; + new project at the end of the list makes a project", async () => {
  const p = await projects();
  try {
    const api = p.at("api");
    await p.t.mockMouse.moveTo(api.x, api.y);
    await p.t.renderOnce();
    const plus = p.lines()[api.y].lastIndexOf("+");
    expect(plus).toBeGreaterThan(api.x);
    await p.t.mockMouse.click(plus, api.y);
    expect(p.app.confirm?.operation).toBe("new-session");
    await p.type("review");
    expect(p.launched().at(-1)).toEqual([
      "create",
      "review",
      "--dir",
      "/w/api",
      "--subfolder",
      "review",
      "--project",
      "studio/api",
    ]);
    // An empty name takes the suggested one.
    p.app.askOperation({
      operation: "new-session",
      path: "inbox",
      dir: "/w/notes",
    });
    await p.type("");
    expect(p.launched().at(-1)).toEqual([
      "create",
      "inbox",
      "--dir",
      "/w/notes",
      "--subfolder",
      "inbox",
      "--project",
      "inbox",
    ]);
    const add = p.at("+ new project");
    await p.t.mockMouse.click(add.x + 2, add.y);
    expect(p.app.confirm?.operation).toBe("new-project");
    await p.type("studio/inbox");
    expect(p.launched().at(-1)).toEqual([
      "create",
      "inbox",
      "--folder",
      "inbox",
      "--subfolder",
      "inbox",
      "--project",
      "studio/inbox",
    ]);
    // A project with an old directory label takes a new session too, in that directory.
    const old = "/srv/state/workspaces/workbench";
    p.app.askOperation({ operation: "new-session", path: old, dir: old });
    await p.type("tools2");
    expect(p.launched().at(-1)).toEqual([
      "create",
      "tools2",
      "--dir",
      old,
      "--subfolder",
      "tools2",
      "--project",
      old,
    ]);
    // Ending a project names its sessions and asks with one key.
    p.app.askEndProject("studio");
    await p.t.renderOnce();
    expect(p.lines().join("\n")).toContain("enter ends · esc keeps");
    p.t.mockInput.pressEscape();
    await Bun.sleep(40);
    expect(p.app.endingProject).toBeUndefined();
    // A project without sessions is only forgotten.
    p.app.askEndProject("empty");
    expect(p.app.endingProjectSpans()[0].text).toContain(
      "forget this project?",
    );
    p.t.mockInput.pressEscape();
    await Bun.sleep(40);
    expect(p.app.endingProject).toBeUndefined();
  } finally {
    await p.t.dispose();
  }
});

test("ending a project asks with one key and ends its sessions; a session asks in its row and can keep its shells", async () => {
  const p = await projects();
  try {
    const studio = p.at("studio");
    await p.t.mockMouse.moveTo(studio.x, studio.y);
    await p.t.renderOnce();
    await p.t.mockMouse.click(p.lines()[studio.y].lastIndexOf("×"), studio.y);
    await p.t.renderOnce();
    expect(p.lines().join("\n")).toContain("end claude-a, shell-1?");
    const asked = p.launched().length;
    p.t.mockInput.pressEscape();
    await Bun.sleep(40);
    expect(p.app.endingProject).toBeUndefined();
    expect(p.launched().length).toBe(asked);
    p.app.askEndProject("studio");
    p.t.mockInput.pressEnter();
    for (let i = 0; i < 50 && p.app.endingProject; i++) await Bun.sleep(10);
    expect(p.launched().slice(-3)).toEqual([
      ["--end-confirmed", "claude-a", "1:$1:1"],
      ["--end-confirmed", "shell-1", "1:$2:1"],
      ["forget-project", "studio"],
    ]);
    // Ending a session asks in its row; enter ends it with the shells opened from it.
    const claude = p.app.remoteSessions.find((r) => r.name === "claude-a")!;
    p.app.askEnd(claude);
    await p.t.renderOnce();
    expect(p.lines().join("\n")).toContain("end claude-a and 1 shell?");
    p.t.mockInput.pressEnter();
    for (let i = 0; i < 50 && p.app.ending; i++) await Bun.sleep(10);
    expect(p.launched().slice(-2)).toEqual([
      ["--end-confirmed", "claude-a", "1:$1:1"],
      ["--end-confirmed", "shell-1", "1:$2:1"],
    ]);
    // s ends only the session and keeps its shells; esc keeps both.
    p.app.askEnd(claude);
    p.t.mockInput.pressKey("s");
    for (let i = 0; i < 50 && p.app.ending; i++) await Bun.sleep(10);
    expect(p.launched().at(-1)).toEqual([
      "--end-confirmed",
      "claude-a",
      "1:$1:1",
    ]);
    const before = p.launched().length;
    p.app.askEnd(claude);
    p.t.mockInput.pressEscape();
    await Bun.sleep(80);
    expect(p.app.ending).toBeUndefined();
    expect(p.launched().length).toBe(before);
    // Any other key means the question was not meant: it goes away and ends nothing.
    p.app.askEnd(claude);
    p.t.mockInput.pressKey("a");
    expect(p.app.ending).toBeUndefined();
    p.t.mockInput.pressEnter();
    await Bun.sleep(30);
    expect(p.launched().length).toBe(before);
    // Under the pointer a session row shows ×, which asks the same question.
    const notes = p.at("notes");
    await p.t.mockMouse.moveTo(notes.x, notes.y);
    await p.t.renderOnce();
    const close = p.lines()[notes.y].lastIndexOf("×");
    expect(close).toBeGreaterThan(notes.x);
    await p.t.mockMouse.click(close, notes.y);
    expect(p.app.ending?.ref.name).toBe("notes");
  } finally {
    await p.t.dispose();
  }
});

test("a project title dropped between projects reorders them; a double click renames", async () => {
  const p = await projects();
  try {
    const top = () =>
      p.app
        .sessionTree()
        .filter((e) => e.kind === "project" && e.depth === 0)
        .map((e) => (e.kind === "project" ? e.path : ""));
    const until = async (done: () => boolean) => {
      for (let i = 0; i < 100 && !done(); i++) {
        await Bun.sleep(10);
        await p.t.renderOnce();
      }
      // The drop also reads the sessions again and redraws the list; let that land.
      await Bun.sleep(30);
      await p.t.renderOnce();
    };
    expect(top()).toEqual(["archive", "inbox", "studio"]);
    // The blank line above inbox is the place before it.
    const studio = p.at("studio");
    const inbox = p.at("inbox");
    await p.t.mockMouse.drag(studio.x + 1, studio.y, 2, inbox.y - 1);
    await until(() => top()[1] === "studio");
    expect(top()).toEqual(["archive", "studio", "inbox"]);
    // Dropped on Workspace, a project goes first.
    const k = p.at("inbox");
    const nav = p.at("Workspace  Health");
    await p.t.mockMouse.drag(k.x + 1, k.y, nav.x + 1, nav.y);
    await until(() => top()[0] === "inbox");
    expect(top()).toEqual(["inbox", "archive", "studio"]);
    // A double click on a title asks for the new name, filled with the current one.
    const title = p.at("studio");
    await p.t.mockMouse.click(title.x + 1, title.y);
    await p.t.mockMouse.click(title.x + 1, title.y);
    expect(p.app.confirm?.operation).toBe("rename-project");
    expect(p.app.search!.value).toBe("studio");
    // The double click leaves the project open.
    await Bun.sleep(20);
    expect(p.app.collapsed.has("studio")).toBe(false);
    p.app.search!.value = "";
    await p.type("studio2");
    expect(p.launched().at(-1)).toEqual(["move-project", "studio", "studio2"]);
  } finally {
    await p.t.dispose();
  }
});

test("the status shows the link as a dot, and a click opens a card with the Mac, ping and loss", async () => {
  const times = [40, 50, null];
  const p = await projects({
    probe: async () => {
      const ms = times.shift();
      if (ms == null) throw new Error("timeout");
      return ms;
    },
  });
  try {
    const status = p.at("● EC2");
    // The pointer alone opens nothing.
    await p.t.mockMouse.moveTo(status.x + 2, status.y);
    await p.t.renderOnce();
    expect(p.lines().join("\n")).not.toContain("Connection");
    await p.t.mockMouse.click(status.x + 2, status.y);
    await p.t.renderOnce();
    let card = p.lines().join("\n");
    expect(card).toContain("Connection");
    expect(card).toContain(`${p.app.device} → EC2 · connected`);
    expect(card).toMatch(/ping +measuring…/);
    expect(card).toContain("0 open here · 3 on the workstation");
    await p.app.probe();
    await p.app.probe();
    await p.t.renderOnce();
    card = p.lines().join("\n");
    expect(card).toMatch(/ping +50 ms {2}avg 45 ms · jitter 10 ms/);
    expect(card).toMatch(/loss +0 % \(0 of the last 2 tries\)/);
    await p.app.probe();
    await p.t.renderOnce();
    card = p.lines().join("\n");
    expect(card).toMatch(/ping +lost · avg 45 ms/);
    expect(card).toMatch(/loss +33 % \(1 of the last 3 tries\)/);
    expect(card).not.toContain("last read");
    // The card stays while the pointer moves away; a click elsewhere closes it.
    await p.t.mockMouse.moveTo(2, 20);
    await p.t.renderOnce();
    expect(p.lines().join("\n")).toContain("Connection");
    await p.t.mockMouse.click(2, 20);
    await p.t.renderOnce();
    expect(p.lines().join("\n")).not.toContain("Connection");
    // A second click on the status closes the card, and so does Escape.
    await p.t.mockMouse.click(status.x + 2, status.y);
    await p.t.renderOnce();
    expect(p.lines().join("\n")).toContain("Connection");
    await p.t.mockMouse.click(status.x + 2, status.y);
    await p.t.renderOnce();
    expect(p.lines().join("\n")).not.toContain("Connection");
    await p.t.mockMouse.click(status.x + 2, status.y);
    await p.t.renderOnce();
    p.t.mockInput.pressEscape();
    await Bun.sleep(30);
    await p.t.renderOnce();
    expect(p.lines().join("\n")).not.toContain("Connection");
  } finally {
    await p.t.dispose();
  }
});

test("a double click on a session row asks for its new name and renames only that session", async () => {
  const p = await projects();
  try {
    const notes = p.at("notes");
    await p.t.mockMouse.click(notes.x + 1, notes.y);
    await p.t.mockMouse.click(notes.x + 1, notes.y);
    expect(p.app.confirm?.operation).toBe("rename-session");
    expect(p.app.search!.value).toBe("notes");
    p.app.search!.value = "";
    await p.type("inbox-notes");
    expect(p.launched().at(-1)).toEqual([
      "rename",
      "notes",
      "inbox-notes",
      "1:$3:1",
    ]);
  } finally {
    await p.t.dispose();
  }
});

test("the connection probe keeps its interval after the startup glyph settles", async () => {
  const p = await projects();
  try {
    let ticks = 0;
    p.app.probeTimer = setInterval(() => ticks++, 10);
    p.app.startupTimer = setInterval(() => {}, 1000);
    // The first host read has ended, so the header glyph settles and its timer stops.
    p.app.drawLocation();
    expect(p.app.startupTimer).toBeUndefined();
    const before = ticks;
    await Bun.sleep(60);
    expect(ticks).toBeGreaterThan(before);
  } finally {
    clearInterval(p.app.probeTimer);
    await p.t.dispose();
  }
});

test("a click on a project title collapses its sessions and subprojects, and a second click opens them", async () => {
  const orderFile = join(mkdtempSync(join(tmpdir(), "tokiwa-order-")), "order.json");
  const p = await projects({ orderFile });
  try {
    const studio = p.at("studio");
    await p.t.mockMouse.click(studio.x + 1, studio.y);
    await Bun.sleep(30);
    await p.t.renderOnce();
    const names = () => p.app.sessionRows().map((r) => r.name);
    expect(names()).not.toContain("claude-a");
    expect(names()).not.toContain("shell-1");
    expect(names()).toContain("notes");
    // The title says that it is closed and how many sessions it holds.
    const title = p.lines().find((l) => l.includes("studio"))!;
    expect(title).toMatch(/▸ studio +2\b/);
    // The state outlives a restart on this Mac.
    expect(JSON.parse(readFileSync(orderFile, "utf8")).collapsed).toEqual(["studio"]);
    const again = await projects({ orderFile });
    try {
      expect(again.app.sessionRows().map((r) => r.name)).not.toContain("claude-a");
    } finally {
      again.t.renderer.destroy();
    }
    await Bun.sleep(450);
    await p.t.mockMouse.click(p.at("studio").x + 3, p.at("studio").y);
    await Bun.sleep(30);
    expect(names()).toContain("claude-a");
  } finally {
    p.t.renderer.destroy();
  }
});

test("a closed project still shows the sessions that need you", async () => {
  const p = await projects({ orderFile: join(mkdtempSync(join(tmpdir(), "tokiwa-order-")), "order.json") });
  try {
    p.app.collapsed.add("inbox");
    const notes = p.app.remoteSessions.find((r) => r.name === "notes")!;
    notes.attention = 1;
    p.app.drawSessions();
    await p.t.renderOnce();
    const title = p.lines().find((l) => l.includes("inbox"))!;
    expect(title).toMatch(/▸ inbox +1 · ◈ 1 needs you/);
  } finally {
    p.t.renderer.destroy();
  }
});

test("a project dropped on the blank line above the first project goes first", async () => {
  const p = await projects({ orderFile: join(mkdtempSync(join(tmpdir(), "tokiwa-order-")), "order.json") });
  try {
    const top = () =>
      p.app
        .sessionTree()
        .filter((e) => e.kind === "project" && e.depth === 0 && e.path)
        .map((e) => (e.kind === "project" ? e.path : ""));
    expect(top()).toEqual(["archive", "inbox", "studio"]);
    const studio = p.at("studio");
    const archive = p.at("archive");
    await p.t.mockMouse.drag(studio.x + 1, studio.y, 2, archive.y - 1);
    for (let i = 0; i < 50 && top()[0] !== "studio"; i++) await Bun.sleep(10);
    expect(top()).toEqual(["studio", "archive", "inbox"]);
  } finally {
    p.t.renderer.destroy();
  }
});

test("a session dropped on a row of another project moves into that project", async () => {
  const p = await projects();
  try {
    const notes = p.at("notes");
    const claude = p.at("claude-a");
    await p.t.mockMouse.drag(notes.x + 1, notes.y, claude.x + 1, claude.y);
    for (let i = 0; i < 50 && !p.launched().some((c) => c[0] === "project"); i++) await Bun.sleep(10);
    expect(p.launched().find((c) => c[0] === "project")).toEqual(["project", "notes", "studio/api"]);
    // A drop on a row of its own project changes nothing.
    const before = p.launched().length;
    const shell = p.at("shell-1");
    await p.t.mockMouse.drag(p.at("claude-a").x + 1, p.at("claude-a").y, shell.x + 1, shell.y);
    await Bun.sleep(40);
    expect(p.launched().slice(before).filter((c) => c[0] === "project")).toEqual([]);
  } finally {
    p.t.renderer.destroy();
  }
});

test("closing every project keeps their titles, so that a click can open them again", async () => {
  const p = await projects({ orderFile: join(mkdtempSync(join(tmpdir(), "tokiwa-order-")), "order.json") });
  try {
    for (const path of ["studio", "inbox"]) p.app.collapsed.add(path);
    p.app.drawSessions();
    await p.t.renderOnce();
    expect(p.app.sessionRows()).toEqual([]);
    const frame = p.lines().join("\n");
    expect(frame).toContain("▸ studio");
    expect(frame).toContain("▸ inbox");
    await p.t.mockMouse.click(p.at("studio").x + 3, p.at("studio").y);
    await Bun.sleep(30);
    expect(p.app.sessionRows().map((r) => r.name)).toContain("claude-a");
  } finally {
    p.t.renderer.destroy();
  }
});

test("search finds a session of a closed project, and opening it opens the project", async () => {
  const p = await projects({ orderFile: join(mkdtempSync(join(tmpdir(), "tokiwa-order-")), "order.json") });
  try {
    p.app.collapsed.add("studio");
    p.app.drawSessions();
    const found = p.app.searchItems().sessions.find((s) => s.label === "claude-a");
    expect(found).toBeDefined();
    found!.run();
    expect(p.app.collapsed.has("studio")).toBe(false);
  } finally {
    p.t.renderer.destroy();
  }
});

test("a renamed closed project stays closed under its new name", async () => {
  const p = await projects({ orderFile: join(mkdtempSync(join(tmpdir(), "tokiwa-order-")), "order.json") });
  try {
    p.app.collapsed.add("studio");
    p.app.collapsed.add("studio/api");
    p.app.askOperation({ operation: "rename-project", path: "studio" });
    p.app.search!.value = "";
    await p.type("workshop");
    expect(p.launched().at(-1)).toEqual(["move-project", "studio", "workshop"]);
    expect([...p.app.collapsed].sort()).toEqual(["workshop", "workshop/api"]);
  } finally {
    p.t.renderer.destroy();
  }
});
