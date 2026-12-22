# ADR-012 — Boards: drawings reviewed in turns

**Status:** Accepted, 2026-12-22.

## Decision

A board is a feature of this fork that embeds the `@excalidraw/excalidraw` editor (MIT). Mesura Code
stores the drawings and owns everything around them: authors, access, versions, notes, comparison.
People take turns. Nobody edits a version someone else published, and there is no live drawing.

## Why not the alternatives

- **A self-hosted Excalidraw.** The official image has neither sharing nor collaboration, and
  ExcaliDash (LGPL-3.0) documents no comments. Either one adds a second set of accounts and backups
  and still leaves the notes to build.
- **Excalidraw+.** It has comments and guests, but the drawings live in its cloud.
- **tldraw.** It ships anchored comments. Production use needs a license that includes them, priced
  by its sales team.

## Why turns, not live

- What was asked for is asynchronous: annotate someone's work, prepare a version of your own.
- Excalidraw's `reconcileElements` keeps one of two edits to a figure and drops the other without
  saying so. In a review that is lost work.
- A live session could be added later over a shared draft that ends in a normal version.

## Rules that hold it together

- **One service, two doors.** `board/BoardStore.ts` takes a `BoardCaller`. The owner's RPCs and a
  guest's HTTP routes call the same methods, so an access rule cannot exist on one side only. The
  author of anything is the participant the caller resolves to, never an input.
- **A guest is not a session.** The cookie names one participant of one board. No RPC, WebSocket or
  MCP route accepts it, and the guest routes accept no environment session. Upstream's guest links
  were not reused: they show a whole thread, last 24 hours and need T3 Connect.
- **Guest routes read JSON only.** Another port on the same host is same-site, so its form would
  carry the `SameSite=Strict` cookie. A JSON content type forces a preflight that CORS refuses.
- **The server rebuilds every drawing** from an allowlist (`packages/shared/src/boardScene.ts`).
  Links, embeds, images and custom data are where Excalidraw's published XSS reports were, and a
  guest's drawing opens in the owner's app. Adding an element type or field means adding it there.
- **Locking is only for the eye.** A reviewer draws over the version's figures, locked. The server
  keeps only elements whose ids are not in the version, whatever the editor sent.
- **Figures are matched by element id.** Making a version keeps the ids, so comparing works. A figure
  that is cut and pasted gets a new id and reads as removed and added.
- **Draft saves name the revision they replace.** Two devices of one person would otherwise
  overwrite each other in silence.

## Limits accepted

- No images, which also keeps a drawing small enough to live in SQLite (1,000,000 characters).
- Notes stay on the version they were made on. They do not follow a figure into the next one.
- Agents get a board as attachments; there are no MCP tools for it yet.

## Bundling

- Excalidraw loads its fonts by URL, from a public CDN by default. `apps/web/vite/excalidrawAssets.ts`
  ships them with the app and `excalidrawAssetPath.ts` points at them. The Chinese font is most of
  their 13 MB; without it the package would ask the CDN when someone types Chinese.
- `@excalidraw/mermaid-to-excalidraw` is aliased to a stub: boards offer no Mermaid import, and it
  brings a second Mermaid.
- Excalidraw 0.18 supports React 19 but pins older Radix releases that do not say so, hence the
  `peerDependencyRules` entries. Drop them when it updates Radix.

## Upstream merge cost

Commits in the three months before 2026-12-22, from `git log upstream/main -- <path>`:

| File                                                  | Upstream commits | Fork edit                          |
| ----------------------------------------------------- | ---------------: | ---------------------------------- |
| `apps/server/src/server.ts`                           |              162 | 2 imports, 2 layers                |
| `packages/contracts/src/rpc.ts`                       |              110 | 1 import, 8 methods, 8 definitions |
| `apps/web/src/rightPanelStore.ts`                     |               42 | 1 surface kind                     |

`RightPanelTabs.tsx`, `ChatView.tsx` and `CommandPalette.tsx` take one entry each beside this
fork's others. `guestPage.ts` now answers for two pages.
