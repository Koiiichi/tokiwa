# Switching between open views

## Intent

A person who attaches several sessions in one Tokiwa window loses the keyboard on each detach: the earlier view comes back into the pane, but the keyboard goes to the session list, and the Detach hint leaves the footer until a click on the pane. The open views that do not show have no mark, so a person cannot see which sessions still hold a view. Detaching from several sessions should feel like closing tabs: the next one is ready at once.

## Approaches

1. **One session per window.** Each switch opens a new connection, 3 to 4 seconds. Rejected: it gives up the speed of switching between open views.
2. **A tab strip above the pane.** Clear, but it repeats the session list, costs a row, and crowds with split views.
3. **Keep several views; the session list acts as the tab bar.** Chosen by the owner. It fixes the focus loss, keeps a switch instant, and adds no new element.

## Design

- **The view that comes forward keeps the keyboard.** When the view in front closes (a detach, an end of its session, a temp shell that ends) and another view stays open, the most recently used of the other views comes forward with the keyboard in its terminal. The footer then shows its hints, Detach included for a remote view. The keyboard goes to the session list only when no view stays open, or when the person was already in the list when the view closed (the transport closes a few seconds after a detach; this rule exists today and stays).
- **Most recent order.** The app keeps the order in which views last had the keyboard or the pane. "The view that comes forward" and the switch key below use it. Today the app takes the first view in its list.
- **A mark for hidden open views.** A row whose session has a live view that the pane does not show has a dim `╎` in the bar column. `▎` stays for the view in the pane, and `›` for the selected row. A view whose process ended has no `╎`; its row keeps its glyph (`○` or `·`). The row's hover message says `open in this window · enter shows it`.
- **A switch key.** `ctrl+k tab` shows the previous view in most recent order, with the keyboard in it; a second press returns. It works from a terminal and from the list. With one view open it does nothing. Tab steals no letter from the search. The shortcuts sheet and the footer of a terminal list it as `ctrl+k tab  switch` when two or more views are open.

## Non-goals

- No tab strip, no limit of one view, no change to the limit of four views.
- No change to split views (`n`, `]`, `c`) beyond the most recent order.

## Left to the builder

- The exact footer priority of the new hint against the others.
- Docs: `docs/interface.md` (views, rows, keys, footer) and the DESIGN.md session list paragraph on dev-notes.
