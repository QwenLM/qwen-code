# Prompt links in standalone Web Shell

[English](prompt-links.md) | [简体中文](prompt-links.zh-CN.md)

## Problem and scope

The standalone client understands session URLs but cannot receive a draft. Treat linked text as untrusted, not as a user turn. Support `/#prompt=...` and `/session/<id>#prompt=...` (including reverse-proxy base paths and optional `?workspace=<id>`) on the same daemon. Non-chat routes (`/settings`, `/pr-watches`, etc.), standalone/live contexts, and malformed route-relative `/session/` paths are ignored; root chat under a base path ending in `/session` remains valid. Base paths containing an internal `/session/` segment are conservatively ignored because the pathname alone cannot distinguish them from malformed session routes. No sharing UI, guest access, managed host, checkout, model or permission selection. A fragment avoids sending text in HTTP navigation but is not confidential; do not share secrets.

## Design

`client/main.tsx` consumes the fragment before routing and on subsequent same-document `hashchange` navigations, scrubbing it without applying when a foreign `?daemon=` target is requested; managed host ignores prompt links. `client/utils/prompt-link.ts` reuses `inferStandaloneBasePath` and `readNavigationUrl`, preserves unrelated fields including token, rejects duplicate, blank, command-like or oversized inputs (8,000 UTF-16 units), normalizes newlines (`\r\n`, `\r`, `U+2028`, `U+2029`), and strips hidden controls, bidi controls, malformed tags, and stray variation selectors while preserving valid emoji presentation selectors (`U+FE0F`/`U+FE0E` immediately following an emoji base), emoji joins (`U+200D` between emoji), validated RGI tag-sequence flags (England, Scotland, Wales), and orthographic ZWNJ/ZWJ (`U+200C`/`U+200D`) between letters or marks. Only the cleaned text and removal count reach preview. Visible instructions can still be malicious.

`client/App.tsx` presents a plain-text dialog after connection and composer readiness (blocked while loading transcript, read-only preview, or attachments exist), scoped to the current workspace and exact session or empty new chat. Confirm explicitly, with a distinct warning when replacing an existing draft (saving the prior draft to input history first). Hidden-character alerts also appear when a hidden-only or command-like payload is rejected. Never submit, switch context, attach files or populate shell mode. Dismiss on target change. Each pending link captures its target and draft state afresh; ending or replacing a pending link clears the previous snapshot. Accepted text uses ordinary editor draft storage; cancellation leaves it untouched.

## Acceptance

Test Unicode and emoji boundaries (legitimate emoji sequences, RGI tag-sequence flags and orthographic script joiners keep `removed: 0`; smuggled variation selectors/malformed tags/bidi/zero-width are stripped and counted), basePath (including paths ending in `/session`) and `?workspace=` routing, same-document `hashchange` links, token coexistence, target changes, cancellation and replacement. In a browser verify cleaned preview, warning count, no prompt request until manual send, and no repeated import on reload. No open protocol decisions for v1.
