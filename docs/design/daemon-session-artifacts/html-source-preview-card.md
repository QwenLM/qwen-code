# One turn-output card for an HTML source and its saved preview

[English](html-source-preview-card.md) | [简体中文](html-source-preview-card.zh-CN.md)

**Status: implemented.** [#21987](https://github.com/QwenLM/qwen-code/issues/21987) concerns the local HTML publisher with workspace artifact registration and saved previews enabled. This design changes how Web Shell presents a pair, not what either artifact owns or how long it lives.

## What the user sees

Write `report.html`, then publish it from the same turn. Today the [turn selector test](../../../packages/web-shell/client/components/artifacts/turn-output-selectors-snapshots.test.ts) expects two entries: the workspace file and a saved preview. The proposed card is titled `report.html`. **Download** reads the source, not the publisher's wrapped HTML; **Preview** opens that turn's saved snapshot, not the latest publication at its URL. Both records remain independently addressable in the artifact library.

## Record the relationship at publish time

Store one optional, daemon-owned association on the **snapshot descriptor**: the session-local ID of the workspace artifact and its revision at publication. The snapshot's own ID and [turn attribution](artifact-turn-attribution.md) already identify the preview and its turn. Do not create a third artifact or write a reverse pointer to the workspace file: one source may have many saved versions.

The [artifact tool](../../../packages/core/src/tools/artifact/artifact-tool.ts) knows which source it read **before** wrapping it. The session store owns artifact IDs, revisions and workspace content fingerprints. Have the trusted publication path carry the canonical workspace source identity and a witness of the exact source content read. At snapshot registration, resolve exactly one workspace record in the same session, workspace and turn; verify that its recorded revision and content match that read. Only then attach the ID and revision. Never use the digest of the **wrapped** HTML as proof of the source bytes. If the inputs cannot establish a match (including a concurrent edit), save the preview normally **without a link**. Do not guess by title, basename, publication URL, timestamp or content equality alone.

Persist the association with the snapshot and round-trip it in daemon and SDK lists. A public descriptor or client-supplied metadata must not manufacture a link or authorize a file read. A copied session may preserve a link only if its target maps into the copied session; otherwise drop the link. Legacy data needs no migration or backfill.

## Render and act on the pair

Apply existing session, turn, visibility and publication-supersession rules first. In that turn's outputs, pair a visible saved snapshot with its explicitly linked visible workspace artifact. Use the recorded source revision, **not** the workspace artifact's latest revision, to associate an older turn. Keep both IDs on the view model so the [card's actions](../2026-11-30-web-shell-artifact-card-actions.md) can address different records. If pairing is ambiguous, show separate entries. Grouping is not a mutation: it must not extend retention, alter deletion, or hide an independently usable artifact when its partner is absent.

| Source state when acting                          | Download                                                                               | Preview                                  |
| ------------------------------------------------- | -------------------------------------------------------------------------------------- | ---------------------------------------- |
| Source still matches the published revision       | Download workspace source bytes                                                        | Open this snapshot                       |
| Source has changed                                | Label the action **Download current source**; do not imply it is the historical source | Open this snapshot                       |
| Source missing, inaccessible or cannot be checked | Disable source download and say why; do not substitute preview HTML                    | Open this snapshot if available          |
| No available saved preview                        | Keep the source's existing download action                                             | Do not substitute a newer turn's preview |

Recheck the source through the existing authorized workspace read when downloading. A stale descriptor, file size or modification time alone is not proof that the bytes still match. Historical source download is not proposed: the saved preview preserves rendered HTML, not an additional copy of the original source file.

## Acceptance and rollout

1. Write and publish one HTML file. After a daemon restart and reopening the conversation, expect one card with both actions and **two** underlying records. Compare the downloaded bytes with the source, including a case where wrapping changes the HTML.
2. Edit and publish again in a later turn. Each turn must open its own preview; the older card must identify the changed source. Remove the source: its download becomes unavailable and the older preview still opens.
3. Publish two paths with identical names or bytes in one turn. Each explicit pair gets its own card. If the source changes between read and registration, no link is created for the uncertain revision.
4. A failed publish leaves the source visible. A standalone snapshot opens on its own. Old records without links stay separate and older clients may continue to show both records.

Land descriptor persistence and replay before enabling grouping. Test the producer/store contract and the turn selector, then verify the publish → edit → reopen sequence in a real daemon and browser. No change is proposed to publisher validation, file permissions, preview rendering policy, Managed Agent storage, or snapshot reclamation.
