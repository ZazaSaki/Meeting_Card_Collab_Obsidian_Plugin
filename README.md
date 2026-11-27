# Meeting Composer

An Obsidian plugin that turns plain Markdown meeting minutes into a navigable topic index, cards (tickets) that stay
consistent across every note that mentions them, and kanban/matrix boards — with optional **live collaboration**
(shared typing and cursors) through a server you host yourself.

Markdown stays the single source of truth: there is no database, every edit is a plain text change in your notes.

## How it works

1. Write your meeting minutes as markdown files in a configured folder (default: `Atas/`). Use headings (`#`, `##`, etc.) to structure topics — the plugin parses the heading hierarchy to build a topic index.
2. Open the **Topics** sidebar from the ribbon icon (or the command *Open topics sidebar*). It has a search box at the top and every topic and sub-topic from all your minutes below it, grouped into **Organizations**, **Sectors** and **Important topics** — shown as three columns side by side, each scrolling on its own (click a column's heading to fold it into a thin strip) — and sorted by priority, then alphabetically.
3. Click a topic's name to open its full history in the **Topic results** tab: every entry from every meeting file, newest first, each linking back to its heading in the source note. Nothing is written to your vault — results live in memory and update as you edit your minutes.

## Features

- **Topics sidebar** — a native, collapsible tree (Obsidian's own tree styling, indent guides and hover). The arrow (▸) only expands/collapses a topic; clicking the name loads its results. Keyboard: Tab/↑/↓ to move, ←/→ to collapse/expand, Enter to open, Space to toggle. Expanded topics are remembered.
- **Search box** — typing filters the tree to matching topics (with their parents opened and the match highlighted). Press **Enter** (or pick a suggestion) to open the results for that topic, or type `#tag` + Enter to see everything tagged with it. **Esc** clears the box.
- **Topic results tab** — one tab, reused for every search and restored after restarting Obsidian. Shows the path, the number of entries, and each entry's meeting date (a link to the exact heading, with hover preview), tags and rendered notes. Clicking a `#tag` inside the results searches for it. **Ctrl/Cmd-click** a topic or link to open it in a new tab instead.
- **Copy as Markdown** — the copy button in the results header puts the whole compiled history on the clipboard, in the same Markdown format the old `output.md` used.
- **Sector-scoped search** — the 🌐/📍 button in the sidebar header switches between Global (all minutes) and Scoped (clicking a topic under a sector only searches inside that sector).
- **Live refresh** — the tree and the open results rebuild when you write a heading in a minutes file, or when files are added, renamed or removed; the ⟳ button (or *Reload minutes*) re-scans on demand.

### Commands

- Open topics sidebar
- Search topics… (focuses the sidebar's search box)
- Reload minutes (rebuild topic tree)

## v2: cards, recalls and boards

Everything below lives in your meeting notes — no external database. The Topics sidebar and results keep working alongside it.

### Cards

A card opens when the **first non-empty line under a `#`, `##` or `###` heading** carries a lifecycle tag:

```markdown
# Aveiro
## University of Aveiro
### Prof. Silva
Confirm lab equipment budget #open-card #calling ^card-k3x9f2

Initial scope: verify optical sensor quote from vendor.
- Target ceiling: €4,500
```

- Lifecycle tags: `#open-card` / `#open-ticket` (open), `#closed-card` / `#closed-ticket` (closed). A bare `#closed` is ignored.
- The line (without tags and id) is the **title**; other tags (`#calling`, `#urgent`, …) are operational tags.
- When the cursor leaves that line, a random id (`^card-xxxxxx`) is appended. If prose follows directly, a blank line is inserted so the id stays a real Obsidian block (otherwise `[[note#^card-…]]` links don't resolve). The id insertion is not in the undo history.
- Erasing the lifecycle tag undoes the card: once the cursor leaves the line the `^card-…` id is removed too (kept when recalls in other notes link to it, so re-adding `#open-card` restores the card and its history).
- The **description** runs until the next heading, `---`, or recall line.
- Headings are a generic path (H1 › H2 › H3): they can be cities, organizations, people — whatever you use.

### Recalls

From the **Meeting cards** sidebar, *Insert recall* writes this at the cursor:

```markdown
[[2026-11-04 Meeting#^card-k3x9f2|Confirm lab equipment budget]] %%recall:2026-11-11 23:32%% #calling
- Vendor sent revised quote at €4,150.
```

The recall is always written under the card's own heading path: missing headings above the cursor are added first (card under `# Aveiro › ## University of Aveiro`, cursor only under `# Aveiro` → `## University of Aveiro` is inserted before the recall). The timestamp is fixed at insertion; the lines below are collected into the card's history. Adding `#closed-card` at the end of a recall line closes the origin card (once — re-opening it by hand is respected). Erasing that `#closed-card` again re-opens the card, unless another recall that closed it still carries the tag.

The recall line carries the card's identity: its operational tags, and `#closed-card` only when the card is closed. Older recalls without tags are fine ("no opinion" until you add one).

### One ticket, many mentions

A card is mentioned by its own title line and by every recall of it. Changing the **status, tags, title (the recall's `|alias`) or heading** of one mention updates every other mention, earlier ones included, in all notes:

- It runs once the cursor has left the changed line (or, for a moved block, that block), so a half-typed `#urg` never spreads. Files changed outside the editor are handled after ~1.5 s.
- Tags are diffed: added/removed tags are copied, unrelated tags stay.
- Moving a recall block under another heading moves the card and its other recalls under that heading in their own notes (missing headings are created). Editing a heading line itself is a rename, not a move — use **Settings › Headers**.
- When several mentions changed at once (e.g. a sync from another device) the newest recall wins; the conflict is written in the change log.
- Setting **Ticket change propagation**: `Ask` (default, a notice with *Apply to N mentions in M files*), `Auto` or `Off`. The sidebar cards and the drawer show "N mentions in M files".

### Header manager

**Settings › Headers** lists every H1 › H2 › H3 path of the minutes (searchable, with `N× in M files`). ✎ renames one path everywhere: only that exact path (the same name under another parent is untouched; code blocks and front-matter are skipped). The preview counts headings, links (`[[note#Heading]]`, `[[note#Parent#Heading]]`, `[[#Heading]]`), board header columns and topic-list entries before you confirm. Renaming to an existing sibling merges the two, and the preview says so.

### Change log

Every change the plugin writes — board drags, drawer edits, remote close/re-open, ticket sync, heading renames, id fixes — is one entry in `<vault>/.obsidian/plugins/meeting-composer/changelog.jsonl` (time, actor, action, summary, files affected, and the exact replaced text of each file so an undo can be built later). Command **Show change log** (or the button in settings) lists them newest first; expand an entry to see its files and diffs. Automatic `^card-` ids are only logged when *Log automatic card ids* is on. The log keeps the newest 5000 entries / 5 MB.

### Meeting cards sidebar

Ribbon icon **Open meeting cards**. One panel, top to bottom:

- **Search box** — filters the organization tree by branch name (matches highlighted, parents opened) and the card list by title, text, tag or heading; `#tag` filters the cards only. **Enter** selects the first matching branch, **Esc** clears. Buttons: re-index, collapse all, card syntax help.
- **Organization tree** — native collapsible tree with open-card counts. The arrow only expands/collapses; clicking a branch name shows its cards below. The heading under your editor cursor is marked with a dot. Keyboard: ↑/↓ to move, ←/→ to collapse/expand, Enter to select, Space to toggle.
- **Divider** — drag it (or focus it and use ↑/↓) to resize the tree; double-click resets.
- **Cards** — the cards for the selected branch, or for the heading under your cursor while **Follow cursor** (◎) is on, with Open/Closed/All and *Insert recall*. × goes back to all minutes.

Expanded branches, the selected branch, the status filter, follow mode and the tree height are remembered.

### `.orgboard` boards

Command **Create new org board**, the **＋ Board** button on a board, or right-click a folder → *New org board* (asks for a name; start from one simple view or the example views). A board is a JSON file with several views (presets):

- `kanban` or `matrix` layout; columns match `status` (`open`/`closed`), a `tag` (optionally with `requiredTags`), or a `header` path (`aveiro/city-council`).
- Each card appears in exactly one column: closed → closed column; else the most specific tag column (rightmost on ties); else the matching header column; else the open column.
- Dragging a card rewrites its Markdown: tag columns swap tags, status columns swap `#open-card`/`#closed-card`, header columns move the card (and its own sub-heading) under that heading in the same note, creating the heading if needed.
- Click a card to edit title, description and tags, and to read its recall history.
- **Columns ("boxes")**: **＋ Column** opens a form: name, what it shows (a tag, open/closed status, or a heading), extra required tags and a color. Click a column's name or ✎ to edit or delete it; ‹ › move it.
- **Views (tabs)**: **＋ View** adds one (Open/Closed columns, empty, or a copy of the current view). **⚙** or double-clicking the tab edits it: name, layout, drag behaviour, **followed tags** (only cards with at least one of them show; cards matching a column's tag always show), hidden tags, heading scope, show closed cards, tab order, delete.
- **{ } JSON** is still there for raw edits.

### Commands

- Open meeting cards sidebar
- Create new org board
- Insert recall for a card…
- Assign missing card ids & fix card blocks in minutes folder
- Re-index meeting cards
- Show change log
- Show card syntax help (the same guide is at the top of the plugin settings and behind the **?** button in the Meeting cards sidebar)

## Live collaboration (optional)

Several people can work on the same minutes at the same time: every synced note is shared live (you see each
other's letters and named cursors), and notes that aren't open are kept in sync in the background. It needs a
**self-hosted [Meeting Card Collab Server](https://github.com/ZazaSaki/Meeting_Card_Collab_Server)**; there is no
hosted service.

1. Someone runs the server (see its README) and creates the first account with the server's setup code.
2. In **Settings → Meeting Composer → Sync server**, enter the server URL and log in or create an account (others
   need a one-time invite code from a workspace owner: *Invite someone*).
3. Choose a workspace, pick the **Synced folders** (one per line; empty = the minutes folder) and turn on **Live sync**.

The first sync never deletes or overwrites anything: when a note differs from the server, the server version is
kept and yours is saved next to it as `… (conflict date).md`. Try it on a test vault first.

The **topic ordering** (Settings → Topic ordering: Organizations, Sectors, Important topics) is shared with the
workspace too: a change made by any editor reaches everyone. When you join a workspace that already has an
ordering, it replaces yours; a change you make while sync is off is uploaded the next time you connect.

### Network use

- Sync is **off by default**. With it off, the plugin makes no network requests at all.
- When you turn it on, the plugin connects **only to the server URL you enter** (REST for login, a WebSocket for
  live editing). It needs an account on that server.
- What is sent: the notes under your *Synced folders*, your `.orgboard` files, the topic ordering lists, your
  display name and your cursor position while you edit a synced note. Nothing else from your vault leaves your computer.
- No telemetry, analytics or ads. The plugin is free and open source (MIT).

## Settings

| Setting | Default | Description |
|---|---|---|
| Minutes directory | `Atas` | Vault-relative path to the folder containing your `.md` meeting files |
| Search autocomplete | on | Suggest topic names in the Topics search box and in heading lines |
| Auto-reload tree on new heading | on | Rebuild the topic tree when a heading is written in a minutes file |
| Auto-assign card ids | on | Append `^card-…` to new card lines when the cursor leaves them |
| Ticket change propagation | Ask | Keep every mention of a card consistent: Auto / Ask / Off |
| Headers | — | Rename a heading path in every minutes file, link, board column and topic list |
| Log automatic card ids | off | Also log automatic `^card-…` insertions in the change log |
| Organizations / Sectors / Important topics | empty | Your own topic groups for the Topics sidebar (one per line, top = highest priority); shared with the workspace when live sync is on |
| Sync server | off | Server URL, account, workspace, *Synced folders*, *Live sync*, *Debug logging* (see above) |

## Installation

### From the community plugin list
Search for **Meeting Composer** in Settings → Community plugins.

### Manual
1. Download `main.js`, `manifest.json`, and `styles.css` from the latest release.
2. Copy them to `<vault>/.obsidian/plugins/meeting-composer/`.
3. Reload Obsidian and enable the plugin in Settings → Community plugins.

Or clone this repository into `<vault>/.obsidian/plugins/` (the built `main.js` is committed) and update it with `git pull`.

## Requirements

- Obsidian **1.4.10** or later
- Desktop only (mobile is not tested yet)

> **Upgrading from 1.x/early 2.0:** search results are no longer written to `Meeting_Composer_Search/output.md`. An old `output.md` is left untouched (you can delete it); that folder is still skipped when indexing cards. Old *Topic Tree* panels in a saved layout turn into the new Topics sidebar automatically.

## Development

```bash
git clone https://github.com/ZazaSaki/Meeting_Card_Collab_Obsidian_Plugin
cd Meeting_Card_Collab_Obsidian_Plugin
npm install
npm run dev       # watch mode
npm run build     # type-check + production build (main.js)
npm test          # unit and integration tests (vitest)
npm run lint      # eslint with the official Obsidian rules
```

End-to-end sync tests need a built server checkout next to this one (or `MC_SERVER_DIR=<path>`):
`(cd ../Meeting_Card_Collab_Server && npm ci && npm run build:server) && npm run test:e2e`.

Architecture notes: [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

## License

MIT — see [LICENSE](LICENSE).
