# Temp shells on the host and on the Mac

Status: design. Not implemented.

## Intent

The owner often wants a terminal for one quick task: on the EC2 host or on the Mac. Today every host session lands in a project, and a project stays in `projects.json` after its last session ends, until someone forgets it. A local shell does not create a project, but it stays in the list as a `·` row after it exits. Quick work therefore leaves clutter that the owner has to clean up.

A temp shell is a terminal that leaves nothing behind. It ends when the owner is done with it, and it never creates or saves a project. A long job belongs in a regular session. A temp shell that turns out to need more time can become one.

## Goals

- One key opens a temp shell in the pane: `t` on the Mac, `T` (Shift+t) on the host. The search (Ctrl+K) lists both: **Temp shell (local)** and **Temp shell (host)**.
- A temp shell lists in a `temp` group at the end of the list, after `local`. It belongs to no project. The host never writes it to `projects.json`.
- It ends when the owner leaves it (see Lifecycle). Its row then disappears. No `·` row stays.
- When a program other than the shell runs in it, leaving does not end it: a local temp shell asks first, and a host temp shell stays in `temp` and says so.
- `p` on a temp shell makes it a regular one: on the host, a session in the project that the owner names; on the Mac, a regular local shell in the `local` group.
- A dropped connection does not end a host temp shell.
- A host temp shell that nothing ended (for example, the app crashed) still shows in `temp`, and the host ends it after 24 hours without a client.

## Non-goals

- Temp shells from the command line (`tokiwa new --temp`, `tokiwa attach` of a temp shell from a plain terminal). A plain `tmux` detach cannot be told apart from a dropped connection, so only the app applies the rules. A temp shell that a plain terminal attaches stays until the app or the host ends it.
- A change to **Shell here** (`n`) from a regular session, or to regular sessions.
- A limit on the number of temp shells.

## Anti-goals

- A temp shell that outlives the owner's work silently. Each one either ends on leave, asks, or shows in `temp`.
- Lost work from a network blip. A dropped connection keeps the session, as for any host session.
- A new project, a `projects.json` entry or a directory project because of a temp shell.

## Lifecycle

A temp shell is **left** when no pane shows it anymore because of one of these:

| Event | Example |
| --- | --- |
| Detach | `d` on its view |
| Switch | Another session or shell takes its pane, from the list, the search or focus mode |
| Close | `c` closes its pane, or `x` ends it |
| Exit | The owner types `exit`, or the shell ends |
| Quit | `q` quits the app |

These do **not** leave it: Health, the shortcuts sheet and the search, which replace the body and come back; `w` showing the list in the narrow and focus layouts; `]` between two paired views; the keyboard moving to another view while its pane still shows; a dropped connection (the view stays with `○ view closed`, and enter reconnects).

`x` on a temp shell ends it, with the existing end question.

**On the Mac**, the check is instant, so leaving asks in place:

- With no program in the shell, in the foreground or in the background (`cmd &`), the temp shell ends at once. The footer says `ended temp-2`.
- With a program, in the foreground or in the background, its title asks, in the form of the existing end question: `end temp-2? a program runs · enter ends · esc stays`. Enter ends it and completes the action. Esc cancels the action and keeps the temp shell in its pane. Any other key withdraws the question and cancels the action, as the end question does today. For Quit, the existing quit question names the local temp shells that run a program, with the other local shells.

**On the host**, a check costs an AWS round trip of a few seconds, so the action never waits (owner decision):

- The switch, detach, close or quit happens at once.
- In the background, the app asks the host to end the session only when no pane shell runs a program, in the foreground or in the background. The host checks and ends in one step, with the identity check, so the state cannot change between them.
- When a program runs, the host keeps the session. It stays in `temp`, and the footer says `temp-2 kept · a program runs · x ends`. The owner attaches it again or ends it with `x`.
- When the request fails (for example, the network is down), the row stays in `temp`, and the footer names the failure.
- On Quit, the app sends these requests and does not wait for them, as it never waits for a launcher call to quit. A request that does not reach the host leaves the session in `temp` for the next start, and the 24-hour end covers it after that.

## Host side (approach A)

`tokiwa new NAME --temp` (an internal form that the app calls; documented as internal) creates a normal tmux session through the existing start path, in the default workbench folder (`TOKIWA_WORKDIR`, today `/srv/development/state/workspaces/workbench`). It sets `@tokiwa_session 1` and `@tokiwa_temp 1`, and no `@tokiwa_project`. The snapshot reports the temp mark. A temp session never counts toward a directory project, and `projects.json` never gets an entry for it.

The app ends a temp session with the existing identity-checked end command, so an old row cannot end a new session of the same name.

`p` on a host temp session removes `@tokiwa_temp` and sets `@tokiwa_project`, through the existing move path, which saves the project.

The host ends a temp session that has had no client for 24 hours, by the same identity-checked end. The builder chooses where this runs; a host job that already runs on a schedule is preferred over a new one.

## Mac side

`t` starts a local shell as today (`$SHELL -l` in the home directory, the same environment), marked temp in the app. It lists in `temp`, not in `local`. The leave rules above apply. `p` clears the mark, and the shell moves to `local` with the existing behaviour: it stays until it is closed or the app quits. `g` and the shells of `projects.json` do not change.

## Shell here on a temp shell

`n` on a temp shell opens a temp child: on the host, the child gets `@tokiwa_temp 1` and `@tokiwa_parent`, and no project; on the Mac, a local temp shell. It lists under its source in `temp`. It ends with its source, by the same rules, and it follows the leave rules itself when its own pane closes.

## Names

Temp shells are named `temp-N`, with the smallest N that no temp shell uses, counted across the Mac and the host, so that two temp shells never share a name. Each row of the `temp` group says where it runs: `local` or `host`, dim, after the name. A rename (`p` to a project, or **Rename session**) keeps the session.

## Approaches

- **A. A temp mark on a normal host session (chosen).** The host labels a tmux session as temp, as it already labels the project, the parent and Tokiwa's own sessions. The app ends the session when the owner leaves it. It keeps both rules: gone on leave, kept on a dropped connection. The cost: when the app does not end it (a crash, a sleep), the session stays until the next visit or the 24-hour end. It shows in `temp` meanwhile, so it never hides.
- **B. tmux ends it.** tmux can destroy a session when its last client leaves. Nothing could stay behind, but a dropped connection also counts as leaving, so a network blip would end the work. The ask-first question also has no good place.
- **C. No tmux.** A plain shell over the connection, gone when it closes. No reconnect after a drop, no reuse of the attach and view code, and `p` cannot make it a session.

The owner chose A.

## Decisions by the owner

- A program counts also when it runs in the background of the shell (`cmd &`, `nohup cmd &`): the test is a child process of the pane shell, as terminal emulators test it before they close a tab (2026-12-01).
- The word for this computer is `local`, not `Mac`: `Temp shell (local)`, and `local` on the row (2026-12-01).

- Leaving means detach, a switch to another session, or a quit (2026-12-01).
- Leaving with a running program asks first; with only a shell, it ends at once. A long job belongs in a regular session (2026-12-01).
- Approach A (2026-12-01).
- Leaving a host temp shell never waits: the host ends it only when only the shell runs, and keeps it otherwise (2026-12-01).
- `t` becomes the temp local shell and `T` the temp host shell. The lasting `t` shell goes (2026-12-01).

## Calls made in this design (the owner can change them)

- A dropped connection does not end a host temp shell.
- Health, the sheet and the search do not count as leaving.
- The `temp` group sits after `local`.
- `p` on a local temp shell keeps it as a regular local shell.
- The 24-hour end for a host temp shell without a client.
- The names `temp-N`, counted across the Mac and the host, with a dim `local` or `host` on each row.
- `n` on a temp shell opens a temp child that ends with its source.
- `w` (narrow and focus layouts) and `]` do not count as leaving; `x` ends a temp shell with the existing question.
- The leave rules differ by place: the Mac asks in place, the host never waits (the owner chose the second).

## Left to the builder

- The interface of the snapshot field for the temp mark, and of the internal `--temp` form.
- Where the 24-hour end runs on the host.
- The internal host command that ends a temp session only when only the shell runs, with the identity check.
- The Shift check for `T` in the key handling (today `t` matches either case).
- The documentation (interface.md, sessions-and-projects.md, DESIGN.md on dev-notes) and the tests.
