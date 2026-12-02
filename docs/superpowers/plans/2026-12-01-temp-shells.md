# Temp Shells Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** `t` opens a temp shell on the Mac and `T` a temp shell on the host; a temp shell lists in a `temp` group, ends when the owner leaves it, and never creates or saves a project.

**Architecture:** The host marks a tmux session with `@tokiwa_temp 1` and reports it in the snapshot as `temp`. The app keeps a `temp` flag on local views and on snapshot rows, lists both in a `temp` group, and runs one leave routine whenever a temp view stops being visible. A host temp session ends through a new conditional end (`end-temp`) that tmux evaluates in one step: the identity, the temp mark, and only shells in every pane.

**Tech Stack:** Bash and embedded Python (host/terminal-session.sh), Bash (bin/tokiwa), TypeScript on Bun with OpenTUI (app/), unittest with a real tmux (host/tests), bun test (app/).

**Spec:** `docs/superpowers/specs/2026-12-01-temp-shells-design.md` on the dev-notes branch.

## Global Constraints

- Temp names: `temp-N`, the smallest N that no temp shell uses, counted across the Mac views and the host rows of the last snapshot.
- The group title: `temp`. It sits after the `local` group. Each row shows a dim `mac` or `host` after the name.
- Notices, exact copy: `ended temp-2`; `temp-2 kept · a program runs · x ends`.
- Local leave question, exact copy: `end temp-2? a program runs · enter ends · esc stays`.
- Search entries, exact copy: `Temp shell (Mac)`, `Temp shell (host)`.
- Host 24-hour end: a temp session with `session_attached == 0` whose later of `session_last_attached` and `session_created` is more than 86400 seconds ago.
- The shell names that count as "only a shell": bash, zsh, sh, dash, fish, ksh, tcsh, csh, with an optional leading `-` (the same set as `SHELLS` in app/sessions.ts).
- The host runs tmux 3.4. The all-panes check is this format (verified on tmux 3.4 and 3.8): `#{W:#{P:#{?pane_dead,,#{?#{m/r:^-?(bash|zsh|sh|dash|fish|ksh|tcsh|csh)$,#{pane_current_command}},,x}}}}`. It is empty when only shells run.
- The app never waits for a launcher call to quit (app.ts comment near `renderer.on("destroy")`).
- Public repository: no internal project names, session names or private paths in code, tests, commits or PR text.

## Review Focus

1. A path that hides a local temp view without the leave question (a click in focus mode, a search result, `g`): the backstop in `layoutPanes` keeps the shell and shows the kept notice instead of ending a running program. Test in Task 6.
2. A snapshot row named `temp-N` that is not temp (an old session someone named so): it lists in its project, and the name counter still skips its N. Test in Task 4.
3. `end-temp` on a session that lost its temp mark (moved to a project with `p` between the leave and the call): the host refuses, and the app keeps the row. Test in Task 2.
4. Leaving a host temp shell while the network is down: the switch completes at once, the row stays in `temp`, and the footer names the failure. Test in Task 7.
5. Quit with host temp views open while the launcher hangs: the app exits at once. Test in Task 7.

---

### Task 1: Host temp sessions: create, report, child, promote

**Files:**
- Modify: `host/terminal-session.sh` (argument checks at lines 77-87; `start_shell` 202-209; `snapshot)` 1418-1474; `project)` 1623-1630; `new)` 1776-1790; the attach fall-through 1825-1826)
- Modify: `bin/tokiwa` (`new|attach|view|project)` 294-309; the interactive `start-session` path 1060-1066; help text)
- Test: `host/tests/test_terminal_sessions.py`, `host/tests/test_terminal_cli.py`

**Interfaces:**
- Produces: host mode `temp NAME`: creates session NAME in `$workdir` through `start_shell`, sets `@tokiwa_temp 1`, sets no `@tokiwa_project`, then attaches as `new` does. Fails with `This session exists. Use tokiwa attach NAME.` when NAME exists.
- Produces: snapshot field `temp: bool` on each session (`@tokiwa_temp == '1'`).
- Produces: `new NAME SOURCE` from a temp SOURCE sets `@tokiwa_temp 1` and `@tokiwa_parent` on NAME and no `@tokiwa_project`.
- Produces: `project NAME LABEL` also runs `set-option -u @tokiwa_temp` on NAME.
- Produces: launcher command `tokiwa temp NAME` (internal; through the interactive start-session path, like `new`).

- [ ] **Step 1: Write the failing host tests** in `test_terminal_sessions.py`, using `Server` and `ModelHelpers.rows()`:
  - `test_a_temp_session_has_the_mark_and_no_project`: `temp temp-1`, called as the existing tests call `new`, then the snapshot row has `temp == True`, `project` equal to its `cwd`, and `projects.json` has no entry.
  - `test_a_shell_from_a_temp_session_is_temp_and_has_no_project`: `new temp-2 temp-1`; row `temp-2` has `temp == True`, `parent` equal to `temp-1`'s session id, and the tmux option `@tokiwa_project` is unset.
  - `test_a_project_move_clears_the_temp_mark`: `project temp-1 <b64 'team/api'>`; the row has `temp == False` and `project == 'team/api'`.
  - `test_an_existing_name_refuses_temp`.
- [ ] **Step 2: Run** `python3 -m unittest host/tests/test_terminal_sessions.py -k temp` — expect FAIL (unknown mode `temp`, missing field `temp`).
- [ ] **Step 3: Implement** the `temp)` mode (add it to the mode `case` at 78-85 and to the argument count at 77), the snapshot field, the temp branch in `new)` (read `@tokiwa_temp` of the source next to `@tokiwa_project`; when it is `1`, set the mark and skip the project), and the unset in `project)`.
- [ ] **Step 4: Write the failing CLI test** in `test_terminal_cli.py`: `test_temp_uses_the_interactive_path_with_one_name` — `tokiwa temp temp-1` reaches the fake `aws ssm start-session` with the helper mode `temp` and the quoted name; `tokiwa temp` with no name or two names fails with the usage error.
- [ ] **Step 5: Implement** `temp` in `bin/tokiwa` beside `new` (name check, `$# -eq 2`), and route it through the start-session path at 1060-1066. Do not add it to the Run Command list at line 585.
- [ ] **Step 6: Run** `python3 -m unittest host/tests/test_terminal_sessions.py host/tests/test_terminal_cli.py` — expect PASS.
- [ ] **Step 7: Commit** `git commit -m "host: temp sessions with a mark, a temp child, and promotion by project"`

### Task 2: Host conditional end and the 24-hour end

**Files:**
- Modify: `host/terminal-session.sh` (identity modes at 152-156; new `end-temp)` beside `end)` 1475-1501; `temp)` from Task 1)
- Modify: `bin/tokiwa` (an `end-temp` case beside `--end-confirmed` 184-187; the Run Command mode list at 585)
- Test: `host/tests/test_terminal_sessions.py`, `host/tests/test_terminal_cli.py`

**Interfaces:**
- Consumes: the `@tokiwa_temp` mark (Task 1).
- Produces: host mode `end-temp NAME IDENTITY`. One `tm if-shell -F` with the condition `identity_ok && @tokiwa_temp == 1 && ALL_SHELLS == ''` (ALL_SHELLS is the format in Global Constraints) kills the session and prints `ended`; otherwise it prints `kept`. A missing session prints `gone`. It writes `audit end-temp` on `ended`.
- Produces: launcher command `tokiwa end-temp NAME IDENTITY`, a Run Command mode; its last output line is exactly `ended`, `kept` or `gone`.
- Produces: `temp NAME` first ends each other temp session that meets the 24-hour rule in Global Constraints, with the identity check of `end)` and no shell condition.

- [ ] **Step 1: Write the failing host tests:**
  - `test_end_temp_ends_an_idle_temp_session` → output `ended`, the session is gone.
  - `test_end_temp_keeps_a_temp_session_that_runs_a_program`: `send-keys 'sleep 30' Enter` in a second window → `kept`, the session stays.
  - `test_end_temp_refuses_a_session_without_the_mark` (Review Focus 3): a regular session, and a temp session after `project` → `kept`.
  - `test_end_temp_refuses_a_replaced_identity` → `kept`.
  - `test_end_temp_of_a_missing_session_says_gone`.
  - `test_temp_ends_old_unattached_temp_sessions`: a temp session with `session_created` faked older than 86400 s (set the option the code reads, or create it with a stubbed clock through an environment variable the code reads; the implementer picks one and documents it in the test) and no client is gone after `temp temp-9`; a regular session of the same age stays.
- [ ] **Step 2: Run** `python3 -m unittest host/tests/test_terminal_sessions.py -k end_temp` — expect FAIL.
- [ ] **Step 3: Implement** `end-temp)` (add it to the identity modes at 152-154) and the sweep at the start of `temp)`.
- [ ] **Step 4: Write the failing CLI test** `test_end_temp_runs_as_a_run_command_with_name_and_identity`, beside `test_end_confirmed_is_unchanged`.
- [ ] **Step 5: Implement** `end-temp` in `bin/tokiwa`.
- [ ] **Step 6: Run** both host test files — expect PASS.
- [ ] **Step 7: Commit** `git commit -m "host: end a temp session only while it runs only shells, and end old idle ones"`

### Task 3: Backend client

**Files:**
- Modify: `app/backend.ts` (`SessionRef` 8-39; `sessions()` 257-285; beside `shellCommand` 309-320 and `end` 387-392)
- Test: `app/backend.test.ts`

**Interfaces:**
- Consumes: snapshot `temp`; `tokiwa temp NAME`; `tokiwa end-temp NAME IDENTITY` (Tasks 1-2).
- Produces: `SessionRef.temp?: boolean` (true only when the snapshot says `true`).
- Produces: `tempCommand(name: string): string[]` → `[launcher, "temp", name]`. It refuses a name that the last snapshot already holds.
- Produces: `endTemp(ref: SessionRef): Promise<"ended" | "kept" | "gone">`. No `resolve` read: the host checks the identity.

- [ ] **Step 1: Write failing tests** with `stub(body)`: `"the snapshot parser keeps the temp mark"`; `"endTemp reads ended, kept and gone from the last line"`; `"endTemp rejects other output"` (throws).
- [ ] **Step 2: Run** `cd app && ./node_modules/.bin/bun test backend.test.ts` — expect FAIL.
- [ ] **Step 3: Implement** the field, `tempCommand` and `endTemp`.
- [ ] **Step 4: Run** the same command — expect PASS.
- [ ] **Step 5: Commit** `git commit -m "app: backend calls for temp sessions"`

### Task 4: The `temp` group, names and keys

**Files:**
- Modify: `app/app.ts` (`Shell` type 291-312; `remoteRows()` 3987-4024; `sessionTree()` 4030-4065; the row drawing near 4396; `createActions()` 886 `local-shell` 922-929)
- Modify: `app/sessions.ts` (`projectTree` 65-136, only if the temp rows need a filter there)
- Modify: `app/shortcuts.ts` (`KEYMAP` `t` 51-56; new `T`; `directKey` 186-199)
- Test: `app/sessions.test.ts`, `app/projects.test.ts`, `app/shortcuts.test.ts`

**Interfaces:**
- Consumes: `SessionRef.temp` (Task 3).
- Produces: `Shell.temp?: boolean`.
- Produces: `nextTempName(): string` on `App`: the smallest free `temp-N` over local views named `temp-N` and snapshot rows named `temp-N`, temp or not (Review Focus 2).
- Produces: binding `T` (action id `temp-host`) and the changed `t` (action id `local-shell`, label `Temp shell (Mac)`); `temp-host` label `Temp shell (host)`. Both appear in the search.
- Produces: `directKey` matches an upper-case binding only with Shift and a lower-case binding only without it.

- [ ] **Step 1: Write failing tests:**
  - `shortcuts.test.ts`: `"T needs Shift and t refuses it"`.
  - `projects.test.ts`: `"temp rows list in a temp group after local, with mac or host, and make no project"` — a snapshot with a temp row `temp-1` (cwd `/w`), a temp child `temp-2`, and a regular session in `/w`; the tree has no directory project for the temp rows, a `temp` title after `local`, `temp-2` under `temp-1` with `└`, and the row text ends with `host`.
  - `projects.test.ts`: `"a session named temp-3 that is not temp stays in its project, and the next temp name skips 3"`.
- [ ] **Step 2: Run** `./node_modules/.bin/bun test shortcuts.test.ts projects.test.ts sessions.test.ts` — expect FAIL.
- [ ] **Step 3: Implement.** Build the `temp` group as the `local` group is built: a project entry titled `temp` holding the temp local views and the temp snapshot rows, with children nested by `parent`. Keep temp rows out of the input of `projectTree`.
- [ ] **Step 4: Run** the same tests and the full `bun test` — expect PASS. Update existing tests that expect `t` to start `shell-N` in `local` (for example landing.test.ts "a local shell starts only from its key").
- [ ] **Step 5: Commit** `git commit -m "app: a temp group, temp names, and the t and T keys"`

### Task 5: Start temp shells

**Files:**
- Modify: `app/app.ts` (`startShell` 1708-1797; the `local-shell` action; a `temp-host` action modelled on `shellHere` 1468-1548)
- Test: `app/workspace.test.ts`, `app/close-shell.test.ts`

**Interfaces:**
- Consumes: `nextTempName()`, `Shell.temp`, `backend.tempCommand` (Tasks 3-4).
- Produces: `startTempLocal(): void` — `startShell(nextTempName(), false, homedir())` with `temp: true`, active in the pane.
- Produces: `startTempHost(): Promise<void>` — `startShell(name, true, homedir(), backend.tempCommand(name))` with `temp: true`, then the identity poll that `shellHere` uses (6 reads, 2 s apart).

- [ ] **Step 1: Write failing tests:** `"t opens a temp shell named temp-1 in the pane"`; `"T opens a host temp shell and attaches it after its identity shows"` (fake `BackendClient` whose snapshot returns `temp-1` with `temp: true` on the second read).
- [ ] **Step 2: Run** them — expect FAIL.
- [ ] **Step 3: Implement** both starts.
- [ ] **Step 4: Run** them and the full `bun test` — expect PASS.
- [ ] **Step 5: Commit** `git commit -m "app: start temp shells on the Mac and on the host"`

### Task 6: Leaving a local temp shell

**Files:**
- Modify: `app/app.ts` (`askClose` 2535-2543, `closing` and `closingSpans` 2566-2593, `afterExit` 3925-3949, `layoutPanes` 1348, `openRow` 4756-4771, `detach` 3664-3667, `closeAuxiliary` 1660-1673, `askQuit` 2550-2565, the `project` action 962-968)
- Test: `app/close-shell.test.ts`

**Interfaces:**
- Consumes: `Shell.temp`, `foregroundProgram` (app/pty.ts).
- Produces: `visible(): Shell[]` — the active view and its pair.
- Produces: `confirmLeave(run: () => void): void` — when `run` would hide a local temp view that has a foreground program, set `closing = { shell, program, quit: false, then: run }` and draw the leave question; enter ends the view and calls `run`; esc and any other key cancel `run`. Otherwise it ends each local temp view that `run` hides, then calls `run`.
- Produces: in `layoutPanes`, a backstop: a local temp view that became hidden without `confirmLeave` ends when it runs only a shell, and otherwise stays and shows the kept notice.

- [ ] **Step 1: Write failing tests** (real `startShell`, real `foregroundProgram`):
  - `"switching away from an idle local temp shell ends it and leaves no row"` — notice `ended temp-1`; no `·` row.
  - `"switching away while a program runs asks; esc stays in the pane"` — question text exactly as in Global Constraints; after esc the temp view is active.
  - `"enter ends the temp shell and completes the switch"`.
  - `"exit in a temp shell removes its row"`.
  - `"Health, the sheet, the search, w in the narrow layout and ] do not leave a temp shell"`.
  - `"p keeps a local temp shell as a regular local shell"` — it moves to `local`, and a later switch does not end it.
  - `"q asks for a local temp shell that runs a program"` — the existing quit question lists it.
  - Review Focus 1: `"a hidden local temp shell that runs a program and skipped the question stays and says kept"` — set `active` directly, call `layoutPanes()`.
- [ ] **Step 2: Run** `./node_modules/.bin/bun test close-shell.test.ts` — expect FAIL.
- [ ] **Step 3: Implement.** Wrap `openRow`, the search's session results, the focus-mode navigation, the new-view actions (`t`, `T`, `g`) and `closeAuxiliary` in `confirmLeave`. `d` and `x` on the temp view itself follow the same ending. `afterExit` drops an exited temp view instead of keeping a `·` row.
- [ ] **Step 4: Run** the file and the full `bun test` — expect PASS.
- [ ] **Step 5: Commit** `git commit -m "app: end a local temp shell when the owner leaves it"`

### Task 7: Leaving a host temp shell

**Files:**
- Modify: `app/app.ts` (the leave routine from Task 6; `cleanup` 5379-5395; `notify` 3734-3749; `discardView` 1550-1565; the `project` action)
- Test: `app/child-shell.test.ts` or a new `app/temp-shell.test.ts`; `app/quit.test.ts`

**Interfaces:**
- Consumes: `backend.endTemp` (Task 3); `visible()` and the leave routine (Task 6).
- Produces: `leaveHost(shell: Shell): void` — no await in the caller. It calls `endTemp` for the view's session and for each temp child of it; on `ended` or `gone` it discards the view and notifies `ended temp-N`; on `kept` it leaves the view open and hidden and notifies `temp-2 kept · a program runs · x ends`; on an error it keeps the row and notifies the failure with `notify(text, true)`.
- Produces: `cleanup()` calls `endTemp` for each host temp view without awaiting.

- [ ] **Step 1: Write failing tests** with a fake `BackendClient`:
  - `"switching away from a host temp shell does not wait and ends it in the background"` — the fake `end-temp` resolves after 500 ms; the new view is active before it resolves; then the notice says `ended temp-1`.
  - `"a kept host temp shell stays in temp with the kept notice"`.
  - Review Focus 4: `"a failed end keeps the row and names the failure"`.
  - `"detach of a host temp shell ends it, and a dropped connection does not"`.
  - `"leaving a host temp shell also ends its temp child"`.
  - `"p on a host temp shell moves it to the named project and it is no longer temp"`.
  - Review Focus 5, in `quit.test.ts`: `"q exits at once with a host temp view while end-temp hangs"` — the stub launcher sleeps on `end-temp`.
- [ ] **Step 2: Run** them — expect FAIL.
- [ ] **Step 3: Implement** `leaveHost`, the quit call, and the `p` path (the existing `setProject`, then refresh the row).
- [ ] **Step 4: Run** them and the full `bun test` — expect PASS.
- [ ] **Step 5: Commit** `git commit -m "app: end a host temp shell in the background when the owner leaves it"`

### Task 8: Shell here on a temp shell

**Files:**
- Modify: `app/app.ts` (`shellHere` 1468-1548; `openChildBeside` 3122-3165)
- Test: `app/workspace.test.ts`, `app/child-shell.test.ts`

**Interfaces:**
- Consumes: Task 1 (`new` from a temp source makes a temp child), Tasks 4-7.
- Produces: `n` on a local temp view starts a local temp child named by `nextTempName()`, with `parent` set to the source; `n` on a host temp view names the child by `nextTempName()` and marks the view `temp: true`.

- [ ] **Step 1: Write failing tests:** `"n on a local temp shell opens a temp child that ends with it"`; `"n on a host temp shell opens a temp child listed under it in temp"`.
- [ ] **Step 2: Run** them — expect FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** them and the full `bun test` — expect PASS.
- [ ] **Step 5: Commit** `git commit -m "app: Shell here on a temp shell opens a temp child"`

### Task 9: Documentation

**Files:**
- Modify: `docs/interface.md` (session list 117-130; footer hint 181 and line 48 `t opens a local shell`; keys `t` 208, new `T`; search entries 311-324; Shell here 345-358; Local shells 360-371; a new "Temp shells" section after Local shells)
- Modify: `docs/sessions-and-projects.md` (the model 5-15: a Temp session row; actions 28-47)
- Modify: `docs/architecture.md` (snapshot fields 106-125: `temp`; Run Command modes at 62: `end-temp`)
- Modify on dev-notes: `DESIGN.md` (Session list: the `temp` group and the `mac`/`host` word)

- [ ] **Step 1:** Invoke the `documenting-code` skill. Write each change; correct each sentence that the change makes false (for example, that every host session lands in a project, and that `t` starts `shell-N`).
- [ ] **Step 2: Run** `./node_modules/.bin/bun test docs.test.ts` and the full suites — expect PASS.
- [ ] **Step 3: Commit** `git commit -m "docs: temp shells"`, and commit `DESIGN.md` to dev-notes.
