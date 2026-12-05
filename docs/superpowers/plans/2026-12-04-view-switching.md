# Switching Between Open Views Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** When the view in front closes, the most recently used other view comes forward with the keyboard; hidden open views carry a `╎` mark; `ctrl+k tab` switches to the previous view.

**Architecture:** The app keeps a most-recent list of views, fed by the existing `active` setter. `discardView` and `closeEndedView` use it to choose the view that comes forward and to keep the keyboard in a terminal. The row marker and the footer guide read a new `hiddenView(row)` test. The switch is a new quick key of the search with its own action.

**Tech Stack:** TypeScript on Bun, OpenTUI, `bun test`.

**Spec:** `docs/superpowers/specs/2026-12-04-view-switching-design.md` (dev-notes branch).

## Global Constraints

- Mark for a hidden open view: a dim `╎` in the bar column. `▎` stays for the view in the pane, `›` for the selected row.
- A view whose process ended has no `╎`.
- Hover text addition: `open in this window · enter shows it`.
- Switch key: `ctrl+k tab`; footer and sheet label `switch` (sheet: `Switch view`); shown only with two or more live views.
- The keyboard goes to the list only when no view stays open, or when the list already had the keyboard when the view closed.
- The limit of four views and the split keys (`n`, `]`, `c`) do not change.

## Review Focus

1. A detach whose transport closes after the person clicked into the list: the keyboard must stay in the list (test in Task 1).
2. A detach while a split pair shows: the other view of the pair comes forward, and the pair ends (test in Task 1).
3. Closing a hidden (not front) view: the front view and the keyboard do not move (test in Task 1).
4. `ctrl+k tab` with one live view and one ended view: nothing happens (test in Task 3).
5. The `╎` on a row of a view whose connection dropped (`○`): no mark (test in Task 2).

---

### Task 1: Most-recent order, and the view that comes forward keeps the keyboard

**Files:**
- Modify: `app/app.ts` (the `active` setter near line 545, `discardView` near 1661, `closeEndedView` near 1675)
- Test: `app/views.test.ts` (new; build its `workspace()` helper from the one in `app/controls.test.ts`, with `attach(name)`)

**Interfaces:**
- Produces: `recent: Shell[]` (most recent first, only views in `shells`); `previousView(): Shell | undefined` (the first live view in `recent` other than the active one; a live view has `!exited`).

- [ ] **Step 1: Write the failing tests** in `app/views.test.ts`:
  - `"a detach brings the previous view forward with the keyboard in it"`: attach `web-lead`, then `coder-lead`; detach `coder-lead` and call `app.afterExit(shell)` with `shell.detaching = true`; expect `app.shells[app.active].name === "web-lead"`, `app.listFocused === false`, `app.shells[app.active].terminal.focused === true`, and the footer line contains `detach`.
  - `"the most recently used view comes forward, not the first one"`: attach `web-lead`, `coder-lead`, `notes-lead` (or the third session of the fixture); bring `web-lead` forward, then `notes-lead`; close `notes-lead`; expect `web-lead` in front.
  - `"the keyboard stays in the list when the list had it as the view closed"`: attach two; detach the front one, then `app.focusSessions()` before `afterExit`; expect `app.listFocused === true`.
  - `"the last view that closes gives the keyboard to the list"`: attach one; detach and `afterExit`; expect `app.listFocused === true`.
  - `"closing a hidden view leaves the front view and the keyboard alone"`: attach two; `afterExit` on the hidden one with `detaching = true`; expect the front view unchanged and its terminal focused.
  - `"a detach in a split pair brings the other view of the pair forward"`: open a pair (attach, then `n` or set `app.pair`); detach the front; expect the other view of the pair in front with the keyboard, and `app.pair === undefined`.

- [ ] **Step 2: Run** `cd app && ./node_modules/.bin/bun test views.test.ts`. Expected: the first, second, fifth and sixth tests fail.

- [ ] **Step 3: Implement.**
  - In the `active` setter, move `this.shells[value]` to the front of `recent`.
  - In `discardView`, remove the view from `recent`; when the discarded view was in front, the new active view is the first entry of `recent` that is still in `shells`, else `shells[0]`.
  - In `closeEndedView`, read `this.listFocused` before `discardView`. When `front` is true, the list did not have the keyboard, and a view remains, call `this.returnToTerminal()` and do not call `focusSessions()`. Keep the other paths as they are.
  - Add `previousView()`.
  - Update the doc comments of `detachPane` and `closeEndedView`: the keyboard goes to the list only when no view remains.

- [ ] **Step 4: Run** `bun test views.test.ts controls.test.ts temp-shells.test.ts temp-local.test.ts temp-host.test.ts close-shell.test.ts`. Expected: all pass. A test elsewhere that asserted the keyboard goes to the list after a detach with another view open must change to the new rule; any other failure is a bug.

- [ ] **Step 5: Commit** `git commit -m "Views: the view that comes forward after a close keeps the keyboard"`.

### Task 2: The mark of a hidden open view

**Files:**
- Modify: `app/app.ts` (row marker near line 4721; footer guides near line 3580)
- Modify: `app/sessions.ts` (`stateGuides`, line 397)
- Test: `app/views.test.ts`

**Interfaces:**
- Consumes: none from Task 1.
- Produces: `hiddenView(row: SessionRow): boolean`: true when `row.shell` is in `shells`, is not `exited`, and is not in `visible()`. `stateGuides(name, state, others, stale = false, hidden = false)`.

- [ ] **Step 1: Write the failing tests:**
  - `"a hidden open view has a dim ╎ on its row"`: attach `web-lead`, then `coder-lead`; render; the `web-lead` row line starts with `╎ ` after the leading margin, the `coder-lead` row with `▎ `.
  - `"an ended view has no ╎"`: as above, then set the hidden shell `exited = true` (or end its child) and redraw; the row has no `╎`.
  - `"the footer says a hidden view is open in this window"`: hover the `web-lead` row; the footer contains `open in this window · enter shows it`.
  - In `app/sessions.test.ts` (or the file that tests `stateGuides`): with `hidden = true`, the first two forms end with `· open in this window · enter shows it` and the short form does not.

- [ ] **Step 2: Run** the tests. Expected: fail.

- [ ] **Step 3: Implement.** In the marker part, the text is `› ` when selected, `▎ ` when current, `╎ ` with tone `dim` when `hiddenView(row)`, else two spaces. Pass `hiddenView(row)` to `stateGuides`; it appends `{ text: " · open in this window · enter shows it", tone: "dim" }` to forms one and two. Add `hiddenView` to `rowSignature` input (for example the list of hidden view names) so that the list redraws when a view hides or shows.

- [ ] **Step 4: Run** `bun test views.test.ts sessions.test.ts controls.test.ts indicators.test.ts footer.test.ts`. Expected: all pass.

- [ ] **Step 5: Commit** `git commit -m "Views: a dim mark on the row of an open view that the pane does not show"`.

### Task 3: The switch key, its hints and the docs

**Files:**
- Modify: `app/shortcuts.ts` (`QUICK_KEYS`, `quickKey`, the Terminal group of the key map)
- Modify: `app/app.ts` (actions near line 927; `quickKeys()` near 5358; terminal footer hints near 3797; list footer hints)
- Modify: `docs/interface.md` (views, quick key table, footer table, row marks, Detach row)
- Test: `app/views.test.ts`, `app/shortcuts.test.ts`, `app/docs.test.ts` (existing checks of the docs tables)

**Interfaces:**
- Consumes: `previousView()` from Task 1.
- Produces: quick key `{ key: "tab", id: "switch-view", label: "switch" }`; action `switch-view` with `available: () => !!this.previousView()`; key map entry `{ id: "quick-switch", group: "Terminal", key: "ctrl+k tab", label: "Switch view" }`.

- [ ] **Step 1: Write the failing tests:**
  - `"ctrl+k tab shows the previous view and a second press returns"`: attach `web-lead`, `coder-lead`; press ctrl+k, then tab; expect `web-lead` in front with its terminal focused; repeat; expect `coder-lead`.
  - `"ctrl+k tab works from the list"`: same, starting with `app.focusSessions()`; expect the keyboard in the terminal of the previous view.
  - `"ctrl+k tab does nothing with one live view"`: attach two, mark the hidden one `exited`; press ctrl+k, tab; the front view stays, and the search stays open as an empty search (tab is not search text).
  - `"the footer shows switch only with two live views"`: one view: the terminal footer has no `switch`; two views: it contains `switch ctrl+k tab`.
  - In `app/shortcuts.test.ts`: `quickKey({ name: "tab", sequence: "\t" })` returns the switch key; with `shift: true` it returns undefined.

- [ ] **Step 2: Run** them. Expected: fail.

- [ ] **Step 3: Implement.** `quickKey` matches the switch key on `key.name === "tab"`. The action `switch-view` sets `active` to `previousView()` and calls `returnToTerminal()`; it goes through `confirmLeave(run, target)` as the other view changes do. `quickKeys()` keeps `switch-view` only when the action is available. The terminal footer adds `hint("switch", "ctrl+k tab", "switch", P, …)` when available; choose a priority `P` that drops it before `detach` and `sessions` on a narrow line. Add the same hint to the list footer when available.

- [ ] **Step 4: Update `docs/interface.md`** with the `documenting-code` skill: the quick key row `ctrl+k tab` **Switch view**; the footer row of a terminal; the Detach row (`d`): the view that comes forward keeps the keyboard, the list gets it when no view remains; the row mark table: `╎` dim, an open view that the pane does not show; the Views paragraph: most recent order.

- [ ] **Step 5: Run** `cd app && ./node_modules/.bin/bun test`. Expected: all pass (`projects.test.ts` has a known timing flake about 1 run in 4; rerun it alone once if it fails).

- [ ] **Step 6: Commit** `git commit -m "Views: ctrl+k tab switches to the previous view"`.

### After the tasks

- On dev-notes, add to the DESIGN.md session list paragraph: a row of an open view that the pane does not show has a dim `╎` in the bar column.
- PR on `Koiiichi/tokiwa` after the confidentiality check, a manual scan for internal names, and gitleaks.
