/** Group and describe remote sessions for the workspace list. These are observations, not intent. */
import type { SessionRef } from "./backend";
import type { Activity } from "./state";
import type { Span, Tone } from "./health-view";

/** Name a project directory by its last two path parts, for example `service-a-wt/fix-pr`. */
export function projectTitle(project: string) {
  const parts = project.split("/").filter(Boolean);
  return parts.length ? parts.slice(-2).join("/") : "Ungrouped";
}

export interface SessionGroup<T> {
  project: string;
  title: string;
  items: T[];
}

/**
 * Group sessions by project directory: sort by project,
 * then by name, and start a group at each new project. An empty project groups as Ungrouped.
 */
export function groupSessions<T extends { name: string; project?: string }>(
  rows: T[],
): SessionGroup<T>[] {
  const sorted = [...rows].sort(
    (a, b) =>
      (a.project ?? "").localeCompare(b.project ?? "") ||
      a.name.localeCompare(b.name),
  );
  const groups: SessionGroup<T>[] = [];
  for (const row of sorted) {
    const project = row.project ?? "";
    if (groups.at(-1)?.project !== project)
      groups.push({ project, title: projectTitle(project), items: [] });
    groups.at(-1)!.items.push(row);
  }
  return groups;
}

/** A project in the session tree: a name path such as `studio/api`, or an old directory label. */
export interface TreeProject {
  kind: "project";
  path: string;
  title: string;
  depth: number;
  /** True when the workstation saved the project, so it shows also without sessions. */
  saved: boolean;
}
export interface TreeSession<T> {
  kind: "session";
  item: T;
  /** The depth of its project; a child session is listed one step further in. */
  depth: number;
  child: boolean;
}
export type TreeEntry<T> = TreeProject | TreeSession<T>;

/**
 * Order sessions as a tree of projects. A name path nests: `studio/api` lists under `studio`.
 * A label that starts with `/` is an old directory label: one top-level project titled by its
 * last two path parts. Saved projects show also without sessions. Inside a project, sessions
 * sort by name, and a session opened from another one (its `parent` is that session's `id`)
 * follows it as a child. Subprojects follow the sessions of their project.
 */
export function projectTree<
  T extends { name: string; project?: string; id?: string; parent?: string },
>(rows: T[], saved: string[] = [], order: string[] = []): TreeEntry<T>[] {
  const nodes = new Map<
    string,
    { key: string[]; title: string; depth: number; saved: boolean }
  >();
  const add = (path: string, isSaved: boolean) => {
    if (path.startsWith("/") || path === "") {
      const title = projectTitle(path);
      const node = nodes.get(path) ?? {
        key: [title],
        title,
        depth: 0,
        saved: false,
      };
      node.saved ||= isSaved;
      nodes.set(path, node);
      return;
    }
    const parts = path.split("/");
    parts.forEach((part, i) => {
      const at = parts.slice(0, i + 1).join("/");
      const node = nodes.get(at) ?? {
        key: parts.slice(0, i + 1),
        title: part,
        depth: i,
        saved: false,
      };
      if (i === parts.length - 1) node.saved ||= isSaved;
      nodes.set(at, node);
    });
  };
  for (const row of rows) add(row.project ?? "", false);
  for (const path of saved) add(path, true);
  // Top-level projects follow `order` first, then the rest by name; inside a project, by name.
  const rank = (path: string) => {
    const top = path.startsWith("/") ? path : path.split("/")[0];
    const at = order.indexOf(top);
    return at < 0 ? order.length : at;
  };
  const compare = (a: string[], b: string[]) => {
    for (let i = 0; i < Math.min(a.length, b.length); i++) {
      const c = a[i].localeCompare(b[i]);
      if (c) return c;
    }
    return a.length - b.length;
  };
  const entries: TreeEntry<T>[] = [];
  for (const [path, node] of [...nodes].sort(
    (a, b) => rank(a[0]) - rank(b[0]) || compare(a[1].key, b[1].key),
  )) {
    entries.push({
      kind: "project",
      path,
      title: node.title,
      depth: node.depth,
      saved: node.saved,
    });
    const members = rows
      .filter((r) => (r.project ?? "") === path)
      .sort((a, b) => a.name.localeCompare(b.name));
    const ids = new Set(members.map((m) => m.id).filter(Boolean));
    const place = (row: T, child: boolean) => {
      entries.push({ kind: "session", item: row, depth: node.depth, child });
      for (const kid of members)
        if (kid.parent && kid.parent === row.id && kid !== row)
          place(kid, true);
    };
    for (const row of members)
      if (!row.parent || !ids.has(row.parent)) place(row, false);
  }
  return entries;
}

/**
 * Observe the activity of a session that this view does not attach. A changed pane screen since
 * the previous snapshot of the same session is output. Without that snapshot, the state is unknown.
 */
export function snapshotActivity(
  current: SessionRef,
  previous: SessionRef | undefined,
): Activity {
  if (current.activity_partial) return "partial";
  const panes = current.activity ?? [];
  if (!panes.length) return "unknown";
  if (panes.every((p) => p.dead)) return "exited";
  if (!previous || previous.identity !== current.identity) return "unknown";
  const before = new Map(
    (previous.activity ?? []).map((p) => [p.pane, p.screen]),
  );
  if (!before.size) return "unknown";
  return panes.some(
    (p) => before.has(p.pane) && before.get(p.pane) !== p.screen,
  )
    ? "output"
    : "quiet";
}

const SHELLS = new Set([
  "bash",
  "zsh",
  "sh",
  "dash",
  "fish",
  "ksh",
  "tcsh",
  "csh",
]);
/**
 * True when a shell is the foreground program of every live pane: the session runs no other
 * program, for example no agent. A login shell can report its name with a leading hyphen.
 */
export function runsOnlyShell(ref: SessionRef) {
  const live = (ref.activity ?? []).filter((p) => !p.dead);
  return (
    live.length > 0 &&
    live.every((p) => SHELLS.has(p.command.replace(/^-/, "")))
  );
}

/**
 * The status of a session row, shown as one glyph before its name. `needs-you` means that the
 * session rang the bell; `disconnected` means that the transport of this app ended; `unknown`
 * means that the view has no observation yet.
 */
export type RowState =
  | "output"
  | "quiet"
  | "needs-you"
  | "disconnected"
  | "exited"
  | "starting"
  | "unknown";

export const STATUS_GLYPH: Record<RowState, string> = {
  output: "◆",
  quiet: "◇",
  "needs-you": "◈",
  disconnected: "○",
  exited: "·",
  starting: "◈",
  unknown: " ",
};
/** The tone of each glyph. The throb of output changes its colour in app.ts. */
export const STATUS_TONE: Record<RowState, Tone> = {
  output: "accent",
  quiet: "dim",
  "needs-you": "warning",
  disconnected: "warning",
  exited: "dim",
  starting: "accent",
  unknown: "dim",
};
/** A dim word follows the name only for a state that needs an action. */
export const STATUS_WORD: Record<RowState, string> = {
  output: "",
  quiet: "",
  "needs-you": "needs you",
  disconnected: "view closed",
  exited: "exited",
  starting: "starting",
  unknown: "",
};
/** The glyphs in the order of the Status group of the shortcuts sheet. */
export const LEGEND: { glyph: string; label: string; tone: Tone }[] = [
  ...(["output", "quiet", "needs-you", "disconnected", "exited"] as const).map(
    (state) => ({
      glyph: STATUS_GLYPH[state],
      label: STATUS_WORD[state] || state,
      tone: STATUS_TONE[state],
    }),
  ),
  { glyph: "¹", label: "other clients", tone: "dim" },
];

/**
 * Combine an observation with the bell of the snapshot. A session whose processes ended cannot
 * answer, so `exited` comes first; a bell comes before the state of the transport.
 */
export function rowState(observed: Activity, needsYou: boolean): RowState {
  if (observed === "exited") return "exited";
  if (needsYou) return "needs-you";
  if (
    observed === "disconnected" ||
    observed === "output" ||
    observed === "quiet"
  )
    return observed;
  return "unknown";
}

const SUPERSCRIPT = "⁰¹²³⁴⁵⁶⁷⁸⁹";
/** Write a client count as one superscript digit, `⁹⁺` above nine and nothing for zero. */
export function superscript(count: number) {
  if (count <= 0) return "";
  return count > 9 ? "⁹⁺" : SUPERSCRIPT[count];
}

/**
 * Fit a session row into `width` cells: the name, the superscript count of the clients that are
 * attached elsewhere, then two spaces and the word of a state that needs an action. The name
 * gives way first.
 */
export function sessionRowText(
  name: string,
  word: string,
  clients: number,
  width: number,
) {
  const count = superscript(clients);
  const room = Math.max(4, width - count.length - (word ? word.length + 2 : 0));
  return {
    name: name.length > room ? name.slice(0, room - 1) + "…" : name,
    count,
    word,
  };
}

/**
 * True when a `needs-you` glyph is drawn dim: the row is a stale snapshot (its freshness is set and
 * not `live`) with no connected view. Its title says `last known`, so it asks for nothing now.
 */
export function dimNeedsYou(
  state: RowState,
  row: { freshness?: string; shell?: unknown },
): boolean {
  return (
    state === "needs-you" &&
    !!row.freshness &&
    row.freshness !== "live" &&
    !row.shell
  );
}

/**
 * Describe the sessions outside the pane in one line for focus mode. The sessions that need you
 * stand by name, with the word of their state; the agents that report work are one count. Other
 * sessions are left out: they need nothing. When the line is longer than `width`, the count goes
 * first, then the names after the first join as `N more`.
 */
export function focusStrip(
  rows: {
    name: string;
    needs: boolean;
    word?: string;
    agent?: string;
    /** The row is a stale snapshot: its glyph is dim, not amber. */
    stale?: boolean;
  }[],
  width: number,
): Span[] {
  const named = rows
    .filter((r) => r.needs)
    .map((r): Span[] => [
      {
        text: STATUS_GLYPH["needs-you"],
        tone: r.stale ? "dim" : STATUS_TONE["needs-you"],
      },
      { text: ` ${r.name}${r.word ? ` ${r.word}` : ""}`, tone: "value" },
    ]);
  const working = rows.filter((r) => !r.needs && r.agent === "working").length;
  const count: Span[][] = working
    ? [[{ text: `${working} working`, tone: "dim" }]]
    : [];
  const join = (items: Span[][]) =>
    items.flatMap((item, i) =>
      i ? [{ text: " · ", tone: "dim" as Tone }, ...item] : item,
    );
  const cells = (spans: Span[]) => spans.reduce((n, s) => n + s.text.length, 0);
  const rest = named.length - 1;
  const candidates = [
    [...named, ...count],
    named,
    [
      ...named.slice(0, 1),
      ...(rest > 0 ? [[{ text: `${rest} more`, tone: "dim" as Tone }]] : []),
    ],
  ]
    .filter((c) => c.length)
    .map(join);
  return candidates.find((c) => cells(c) <= width) ?? candidates.at(-1) ?? [];
}

/** What each state means, in a few plain words, for the footer under the pointer. */
const STATE_GUIDE: Record<RowState, (name: string) => string> = {
  output: (name) =>
    `output · the screen of ${name} changed in the last few seconds`,
  quiet: (name) =>
    `quiet · the screen of ${name} did not change since the last read`,
  "needs-you": (name) =>
    `needs you · ${name} asked for a person, or rang the bell while no client viewed it`,
  disconnected: () => "view closed · this app's view ended; enter reconnects",
  exited: (name) => `exited · every process of ${name} ended`,
  starting: (name) => `starting · the workstation creates ${name}`,
  unknown: (name) =>
    `no reading yet · the next read shows whether ${name} changed`,
};

/** The short forms of the state guide, for a narrow footer. */
const STATE_SHORT: Record<RowState, (name: string) => string> = {
  output: () => "output · the screen changed",
  quiet: () => "quiet · no change since the last read",
  "needs-you": (name) => `needs you · ${name} is waiting for a person`,
  disconnected: () => "view closed · enter reconnects",
  exited: () => "exited · every process ended",
  starting: () => "starting",
  unknown: () => "no reading yet",
};

/**
 * Explain the state of a session row in one line of at most `width` cells: its glyph in the
 * colour of the state, then dim words, then the clients that are attached elsewhere. When the
 * line is too long, the client count goes first, then the long explanation. `stale` draws the
 * glyph dim (see `dimNeedsYou`).
 */
export function stateGuide(
  name: string,
  state: RowState,
  others: number,
  width = Infinity,
  stale = false,
): Span[] {
  const forms = stateGuides(name, state, others, stale);
  return forms.find((c) => spanCells(c) <= width) ?? forms.at(-1)!;
}

/** The length of spans in cells. */
export const spanCells = (spans: Span[]) =>
  spans.reduce((n, s) => n + s.text.length, 0);

/** The forms of the explanation of a row state, longest first. */
export function stateGuides(
  name: string,
  state: RowState,
  others: number,
  stale = false,
  hidden = false,
): Span[][] {
  const glyph: Span[] =
    state === "unknown"
      ? []
      : [
          {
            text: `${STATUS_GLYPH[state]} `,
            tone: stale ? "dim" : STATUS_TONE[state],
          },
        ];
  const clients: Span[] = others
    ? [
        {
          text: ` · ${superscript(others)} ${others} other ${others === 1 ? "client is" : "clients are"} attached`,
          tone: "dim",
        },
      ]
    : [];
  // A view of the session is open in this window, out of the pane.
  const open: Span[] = hidden
    ? [{ text: " · open in this window · enter shows it", tone: "dim" }]
    : [];
  return [
    [...glyph, { text: STATE_GUIDE[state](name), tone: "dim" }, ...clients, ...open],
    [...glyph, { text: STATE_GUIDE[state](name), tone: "dim" }, ...open],
    [
      ...glyph,
      { text: STATE_SHORT[state](name), tone: "dim" },
      ...(hidden ? [{ text: " · open here", tone: "dim" as const }] : []),
    ],
  ];
}
