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
