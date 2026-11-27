# Meeting Composer — architecture overview

Meeting Composer is an Obsidian plugin (desktop only, id `meeting-composer`, v2.2.0). It turns plain Markdown meeting minutes into:

1. **A topic index.** Every heading across all minutes is shown in a searchable **Topics sidebar**, with the full chronological history of a topic in a **Topic results** tab.
2. **Cards / tickets.** These are opt-in tasks written inside the minutes. Each one carries a lifecycle tag and a stable block id.
3. **Recalls.** A recall is a block link in a later meeting that adds a dated history entry to a card.
4. **`.orgboard` boards.** These are JSON files that open as kanban/matrix boards over the cards. Dragging a card rewrites the Markdown.

Markdown is the **single source of truth**. There's no database: all state is derived by parsing the notes, and all edits are text rewrites.

The user-facing docs are in the [README](../README.md).

## Domain model

The heading hierarchy (H1 › H2 › H3) is the context path. It's usually *Organization/City › Organization › Person/Sector*. Headings never define a card on their own.

```markdown
# Aveiro
## University of Aveiro
### Prof. Silva
Confirm lab equipment budget #open-card #calling ^card-k3x9f2

Description lines until the next heading / --- / recall line.
```

- **Card trigger:** the first non-empty line under an H1–H3 that carries `#open-card`/`#open-ticket` (open) or `#closed-card`/`#closed-ticket` (closed).
- **Title:** that line without its tags and block id.
- **Operational tags:** the other tags on the title line (`#calling`, `#urgent`, …).
- **Identity:** `^card-xxxxxx`. It's appended automatically when the cursor leaves the line (`AutoIdListener`), and it's the primary key everywhere.
- **Recall:** `[[2026-11-04 Meeting#^card-k3x9f2|Title]] %%recall:2026-11-11 23:32%%`. The lines below it are history. The timestamp is fixed at insertion, and the recall is always written under the card's heading path, with missing headings inserted.
- **Remote close:** `#closed-card` at the end of a recall line closes the origin card once. Erasing it re-opens the card. The keys are persisted in settings as `processedRecallCloses` and `recallClosedBy`.
- **Recall identity:** a recall line also carries the card's operational tags, and `#closed-card` only when the card is closed (`ParsedRecall.tags/status/alias`).
- **Mentions / ticket sync:** the origin line and every recall are *mentions* of one card. Changing status, tags, title (recall alias) or heading of one mention updates all the others (`TicketSync`, setting `ticketPropagation`: auto / ask / off).
- **Change log:** every plugin write is one entry of `<plugin dir>/changelog.jsonl` (reversible minimal changes + file hashes). No undo button yet.
- **Topic groups:** the top-level headings are split into *Organizations* (`priorityBeforeCities`), *Sectors* (`cities`) and *Important topics* (everything else), using lists stored in the settings.

## Code map

| Path | What |
|---|---|
| `main.ts` | Plugin entry. It holds the settings (`MyPluginSettings`) and the settings tab (`MeetingComposerSettingTab`), registers the Topics views and the editor suggest, and creates `MeetingComposerV2`. |
| `src/topics/markdownParser.ts` | The v1 heading parser `MarkdownParser` (topic tree and topic / tag history), used through the `TopicParser` interface. |
| `src/MeetingComposerV2.ts` | Wires v2: store, mutator, auto-id, remote closer, cards sidebar, `.orgboard` view, commands, recall insertion. |
| `src/types.ts` | `HeadingSegment`, `HierarchyPath`, `ParsedCard`, `ParsedRecall`, `CardNode`, board schema. |
| `src/core/` | **Pure logic with no Obsidian imports, unit-tested.** See the next rows. |
| `src/core/syntax.ts` | Regexes and helpers: tags, headings, block ids, recall matching, `slugify`, dates. |
| `src/core/cardParser.ts` | `classifyLines`, `parseFile` (cards + recalls + heading paths), `hierarchyAt`, `locateCard`, `bodyRange`. |
| `src/core/mutations.ts` | Idempotent text transforms: `setStatus`, `addTag`, `removeTag`, `setTitle`, `setDescription`, `moveCardToHeading`, `segmentsForSlug`. |
| `src/core/cardIndex.ts` | `buildCardIndex`: assembles recalls under cards and handles duplicates. |
| `src/core/remoteClose.ts` | Plans for remote close and re-open. |
| `src/core/recallInsert.ts` | `planRecallInsert`, `missingHeadings`. |
| `src/core/boardFile.ts`, `boardEngine.ts`, `boardOps.ts`, `topicBoards.ts`, `pendingTopics.ts` | `.orgboard` schema, column assignment, drag operations, default boards. |
| `src/core/diff.ts` | `minimalChange(before, after)`: the single edit range used for cursor-safe editor writes. |
| `src/core/headingRename.ts` | Header manager: `listHeadingPaths`, `renameHeading`, `renameHeadingLinks`, `renameInBoard`, `renameInList`, `planHeadingRename`. |
| `src/core/changeLog.ts` | `FileChange`/`ChangeLogEntry`, `makeEntry`, hashes, `canRevert`/`revertChange` (for a future undo), JSONL + rotation. |
| `src/core/ticketSync.ts` | Mention snapshots, `planTicketSync(prev, next, changedFiles)`, `applySyncActions`. Recall-line mutations (`setRecallStatus`, `moveRecallToHeading`, …) live in `mutations.ts`. |
| `src/store/VaultCardStore.ts` | Reactive in-memory index of the minutes folder. It re-indexes per file (250 ms debounce), emits `updated`, and offers `getAllPaths()`, `getCards()`, `getParsed()`. |
| `src/sync/MarkdownMutator.ts` | **The only write path.** If the file is open in an editor, it makes one minimal editor change (undoable or not). Otherwise it uses `vault.process`. Every card edit goes through `apply()`. `operation(meta, op => …)` groups writes into one change-log entry; `onWrite` lets TicketSync ignore its own writes. |
| `src/sync/ChangeLog.ts` | Appends finished operations to `changelog.jsonl` via the vault adapter; `ChangeLogModal` (views) shows them. |
| `src/sync/HeaderOps.ts` | Settings → Headers: preview and `renameEverywhere()` (minutes, links, `.orgboard` header columns, topic lists) as one operation. |
| `src/sync/TicketSync.ts` | Keeps mentions consistent: snapshots on store updates, waits until the cursor leaves the changed mention, plans with `planTicketSync`, applies (auto) or asks. Works next to `RemoteCloser` (both idempotent). |
| `src/sync/AutoIdListener.ts` | CM6 listener: assigns a `^card-` id when the cursor leaves the trigger line, and removes it when the tag is erased. |
| `src/sync/RemoteCloser.ts` | Reacts to store updates to apply remote closes and re-opens. |
| `src/views/` | Cards sidebar (React), OrgBoard view, card drawer, board editors, modals, help. |
| `src/topics/` | Topics sidebar, results view, `TopicIndex`, pure `topicModel.ts`. |
| `tests/` | vitest unit tests for the `src/core` and `src/topics/topicModel` logic. `tests/integration/` drives the real store/sync glue through a disk-backed fake `obsidian` module (`tests/mocks/obsidian.ts`, aliased in `vitest.config.ts`). |
| `tests/fixtures/vault/` | Synthetic minutes + board for the trial vault (`scripts/setup-trial-vault.sh`). |

## Conventions

- New logic goes into **pure functions in `src/core/`** with vitest tests. Obsidian glue goes into `src/sync`, `src/store` or `src/views`.
- Never trust stored line numbers. Re-locate by `^card-id` or by heading path in the **current** text.
- Mutations must be **idempotent**: return the same text when the target state already holds.
- Writes go through `MarkdownMutator.apply()`. Automatic writes pass `{ undoable: false }`.
- `main.js` is committed, so rebuild it before committing (`npm run build`).
- Heading paths are compared by **slug** (`slugify` strips accents, lowercases and joins with `-`). The path slug is `seg1/seg2/seg3`.

## Build / test / try

```bash
git submodule update --init --recursive
npm install
npm test            # vitest
npm run build       # tsc (tsconfig.v2.json) + esbuild -> main.js
npm run dev         # watch
```

Trial vault: `scripts/setup-trial-vault.sh [--reset]` builds `~/Projects/MeetingComposer-TestVault` from `tests/fixtures/vault` and symlinks the plugin files. `MC_TRIAL_VAULT=~/Projects/MeetingComposer-TestVault npx vitest run tests/integration/trialVault.test.ts` runs the plan1 checklist against it headlessly.

To try it, copy or symlink `main.js`, `manifest.json` and `styles.css` into `<TEST VAULT>/.obsidian/plugins/meeting-composer/` and enable the plugin. **Always use a throw-away test vault**, never a vault with real notes.

## Live collaboration

`src/collab/` is the optional sync client (off by default). It talks to a self-hosted
[Meeting Card Collab Server](https://github.com/ZazaSaki/Meeting_Card_Collab_Server): one Yjs document per synced
note, bound to the editor with `y-codemirror.next` (live typing and remote cursors), plus a tree document for
renames and deletions. `SyncEngine` reconciles notes that are not open; the first sync never deletes or
overwrites (differing notes keep the server text and get a conflict copy). `src/collab/protocol.ts` and
`src/core/` are shared with the server, which keeps a copy in its `shared/` folder.

Workspace-wide settings live in a second map of the tree document (`SETTINGS_FIELD`): today the topic ordering
(`TOPIC_LISTS_KEY`, last writer wins; on connect a pending local change is uploaded, otherwise the workspace's
value is applied). The server stores it like any other Yjs state, so no server change is needed for new keys.

Ticket sync and remote close ignore changes typed by collaborators (`collabHooks`): the collaborator's own
vault propagates them, so each change is applied once.

## Roadmap

- An undo button on top of the change log (the log already stores reversible per-file diffs).
- Mobile support (untested; the plugin is desktop-only for now).
