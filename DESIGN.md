---
name: Tokiwa
description: The design system of the Tokiwa terminal app.
colors:
  bg: "terminal default"
  surface: "#0a0a0a"
  selected: "#16312a"
  hover: "#0e1f1a"
  fg: "#e3e4e8"
  muted: "#a4a7b1"
  line: "#292929"
  track: "#454850"
  edge: "#3d6e60"
  cpu: "#74c9ad"
  ram: "#9991f3"
  warning: "#d6ad6e"
  critical: "#f2aa9a"
---

# Design System: Tokiwa

## Overview

**Creative North Star: A quiet place to find a terminal and resume work.**

Preserve the diamond wordmark, dark ground, muted context and keyboard controls. These rules apply to the app in `app/`.

**The plain-text Health view is the design language for every view.** A view is native terminal text: bold section titles flush left, rows indented two cells with aligned label and value columns, and dim lines for context. No view uses icons, emoji or images. Colour marks state and keys; it never carries meaning alone where a word or a marker can carry it.

## Colors and typography

Mint identifies CPU, active navigation, keys in the shortcuts sheet, the output glyph `◆`, the session in the pane (its bar and name) and Health bars in the normal state; violet identifies memory. The needs-you glyph `◈` and the view-closed glyph `○` are amber (`warning`), except that `◈` is dim on a row of a stale snapshot with no connected view; the quiet glyph `◇`, the exited glyph `·`, the client count and the state words are dim. Recent output does not imply success. A Health bar and its figure turn amber at 80 % and soft orange (`critical`) at 95 %.

The terminal controls native text size. Bold marks section titles, group titles, the wordmark and the selected row. Muted text carries context: group details, keys and dim hints in the footer, and the header host state. Actions in the sheet, the search and the footer controls use the normal text colour, so a control reads apart from a hint that does nothing. The quick keys in the search are mint, like the keys of the sheet.

## Layout

The root uses two columns of horizontal padding (one below 70 columns), a two-row header with the host state at its right, a navigation row and a two-row footer with one line of controls for the context and a message at its right. Inside a terminal a control is its label then its chord, dim (`copy ctrl+shift+c`); elsewhere its key then its label (`enter attach`). Hints join with ` · `. When the line is too long, the hints that are not controls go first, then the key labels, then the least important controls; `shortcuts` stays. In the list the controls end with `q quit`. The controls stay on the left while a message shows. A message is a notice in dim text (amber for a failure) or, over a session row, that row's state: the glyph in its colour, then dim plain words (`◈ needs you · coder-lead asked for a person, or rang the bell while no client viewed it`), a short form when space is tight. A stale `◈` is dim here too. A notice takes the place of the row state while it shows. A routine notice drops its detail after ` · ` before a control moves, then the least important controls give way. A failure or a notice with controls stays whole and takes the line when it cannot fit; a row state that cannot fit is left out.

**Session list.** The list is a tree of projects. A project such as `shop/api` lists under `shop`, and each level indents two cells. Projects and sessions sort by name, and the order of the top-level projects can be changed by a drag: the blank line above the first project and the lines between projects take a dropped title. A session dropped on a title or on any session row of a project moves into it. A click on a title closes the project, and another opens it: a closed title starts with a dim `▸` and ends with the count of its sessions, dim, and, in amber, `· ◈ N need you` when any does; its rows leave the list. A project title is bold; a project labelled with a directory shows the last two parts of the directory. A shell opened with Shell here lists under its source after `└`. A blank line parts the top-level projects, and `+ new project` follows the last one. A blank line also parts a title from its first session row, so the mark in the bar column never touches the title; a subproject title follows its parent at once. The temp shells list last, under a `temp` title, with a dim `local` or `host` after each name in place of the `shell` word; a temp shell that ends leaves no `·` row. A row is a two-cell bar column, one status glyph and a space, the name column, then two spaces and a dim word. The glyphs are `◆` output, `◇` quiet, `◈` needs you, `○` view closed (this app's view ended; the session can still run) and `·` exited; without an observation the glyph cell is empty. The word appears only for states that need an action: `needs you`, `view closed` and `exited` (and `attaching` while the app attaches). The count of clients attached elsewhere follows the name as one superscript digit (`¹` to `⁹`, then `⁹⁺`), and nothing for zero. Names give way first. The session in the pane has a white `▎` in the bar column, which dims while its terminal has the keyboard, and an accent name. A session whose live view is open in this window but out of the pane has a faint grey `▏` there (the `mark` tone). Neither mark takes a status colour. The selected row has the `selected` band and a `›` marker, which takes the place of the bar. The top bar carries no session status. The terminal's tab title names the session in the pane, for example `web-lead · tokiwa`, and is `tokiwa` with none. A row under the pointer has the `hover` band, the selection band at about 60 % weight, with no marker. At 100 columns and wider, the list is 28 % of the width (36 to 44 cells) beside the terminal pane; below that, with `--layout terminal` or in focus mode, the list and the terminal each take the full width in turn.

**Focus mode.** `z`, or **Focus** in the search, hides the list beside the terminal. While the terminal is in view, the navigation row shows the other sessions after Health in one line: output and needs-you sessions by glyph and name, the rest counted by state (`◆ web-lead · ◈ coder-lead · 4 quiet`), parts joined with ` · `. When the line is too long, the counts join as `N more`, and then the output names join them; needs-you names stay. A stale `◈` is dim here too.

**Empty pane.** Until a session is attached, the right pane shows a bold title and two dim lines: how to attach, and `t opens a local shell · ? shortcuts`.

**Shortcuts sheet.** The sheet replaces the body. A bold title, then four columns of groups (Workspace, Session, Terminal, Health) when they fit, else two, else one. Keys align within a group, in mint; actions follow in the text colour. Below the groups, the legend of the status glyphs (`◆ output  ◇ quiet  ◈ needs you  ○ view closed  · exited  ¹ other clients`): each glyph in its state colour, the labels dim, wrapped at the two-space gaps when it is wider than the sheet. A dim last line names the search key. When the height is short, the blank lines go first; then the sheet scrolls.

**Search.** A 56-cell panel on the `surface` colour, full width below 70 columns, over a cleared view down to the footer. An input row after a mint `›`, then, until the first keystroke, the quick keys in the footer style (`d detach · z focus · w sessions · ? shortcuts`). An empty input lists a few common actions under category titles (Session, Go to, Terminal, Tokiwa), at most three each; a title is dim and a rule in the `track` colour fills the rest of its row, and its items indent two more cells. Typed text lists the matching sessions and actions, sessions first, with titles only when more than one category matches, else under a rule. A result row is the name, and at its right the project of a session or the key of an action, dim. No icons or bracketed hints.

**Health.** A centered column capped at 116 cells. The first line sums up the view: at its left `Needs attention` and the label of each amber or soft orange value, in the colour of the worst, or `No warnings` in the text colour; at its right, dim, the age of the sample (`Last updated 12s ago`, amber when last known). Without room for both, the age moves to the last line. A bold section title sits flush left; its rows indent two cells, with a 16-cell label column. Bars start in the value column, are at most 50 cells wide and give way first when the width shrinks; labels never shorten. In Spend, the bar measures spend so far against the budget, under the `Spent so far:` row; the Forecast row is a number with its share of the budget, amber from 95 % of the budget and soft orange above it. A value that measures a part of a whole reads `used / total` (`8.3 / 30.8 GiB`, `449 / 34,778`); counts have thousands separators and money two decimals. A status level from the host is the last word of its row (`OK`, `Watch`, `Warning`, `Critical`); a `Warning` row is amber and a `Critical` row soft orange. A bar is a heavy line for the filled part with a half-cell end piece, on a thin track line in the `track` colour, so adjacent bars stay separate. Blank lines separate sections only when the whole view fits; otherwise the blank row above the view goes, then the blank lines, and then the view scrolls.

## Elevation and shapes

Flat surfaces establish depth without shadows. Only the search panel is raised, by the `surface` colour; selection is a band, and the pointer highlight a fainter band of the same hue. Panels remain rectangular. The diamond remains native text.

## Motion

One element moves: the output glyph `◆` throbs. Its shape stays; its colour steps from mint toward the `track` colour and back in four 320 ms frames. The glyph updates in place, so the list is not drawn again and a text selection in it stays. With `TOKIWA_REDUCED_MOTION=1` the glyph is still, in mint.

## Components

Each terminal view owns a PTY and terminal screen. Switching views retains that state. The search and the sheet remove terminal focus; closing them restores it. A click in the sidebar outside a row gives the keyboard to the list; a click on a terminal pane gives it back. A click on a footer control keeps the keyboard and the selection where they are. Resize reaches the child PTY. A focused terminal receives every key except Ctrl+K and Ctrl+Shift+C.

A recorded reading (`--snapshot FILE`) is labelled as recorded, and the app adds no readings to it.

## Rules

- Show missing data as `not available` with its reason, never as zero.
- Keep the data source visible: the header names the EC2 host state.
- Do not infer agent intent from terminal output. `needs you` reports the tmux bell flag of the session; it does not say what the program wants.
- Do not take a key from a focused terminal for a new action.
