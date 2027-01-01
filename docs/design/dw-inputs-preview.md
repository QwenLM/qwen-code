# Saved workflow inputs and preview

[English](dw-inputs-preview.md) | [简体中文](dw-inputs-preview.zh-CN.md)

## Problem and scope

WorkflowRunsPage sends only a name although run-saved already accepts JSON. Add a Web Shell launch form, not a scripting language or a new execution route. Keep permissions, approval, retry, replay and running details unchanged.

## Design

- CLI saved detail requests opt into reading `meta.inputs` from the core literal parser. Expose it as untrusted optional metadata in ACP and SDK, alongside static agent call sites, argument depth and configured warning thresholds. No script execution. Calls are not agent totals; warnings are not hard caps. Actual fan-out and cost are unknown. Preview is a snapshot; launch still resolves by name.
- The synchronous shape scan can revisit nested calls. Skip it when the script body after metadata removal exceeds 8 KiB in UTF-8. If the scan is skipped or preview computation fails, omit the optional statistics and keep the metadata and inputs available; when the body exceeds 8 KiB while the body and full source both stay within the 64 KiB hard bound and a preflight or determinism refusal is known, return refusal-only `preview.error` without statistics so it still blocks the launch form, while bodies or sources above the hard bound omit `preview` entirely. Only parsing or validating metadata can set `metaError`.
- When an open dialog receives an updated definition, preserve the draft if the ordered fields still have the same names, types, required flags and defaults. Otherwise initialize the form from the new declaration.
- Example: `inputs: [{name: 'topic', type: 'string', required: true}, {name: 'limit', type: 'number', default: 3}, {name: 'dry', type: 'boolean', default: false}]`. Unique names, typed defaults and required values are Web Shell form rules, not runtime policy. Reject malformed declarations. Use multiline text fields. Reject non-finite numbers and unsafe integers; pass large IDs as strings. Without fields accept any JSON type; blank omits args, whereas null is explicit. Do not store drafts or enter secrets: runs can retain args.
- Gate the dialog on `workflowToolFeatures.runSavedArgs`. Keep the legacy name-only button otherwise. Only confirmation calls the existing session action with SDK input. Never downgrade a draft to a name-only request. Reset on session change.

## Acceptance

Check literal extraction, detail transport, invalid forms, falsy values, cancellation and legacy calls in focused tests. Verify no mutation before confirmation and exact JSON in Chromium against a disposable daemon. No outstanding design questions.
