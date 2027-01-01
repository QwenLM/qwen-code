# Saved workflow preflight (S8)

[English](dw2-preflight.md) | [简体中文](dw2-preflight.zh-CN.md)

## Gap and scope

The saved definition GET extracts metadata and counts sites but does not compile the body. Preview can echo metadata exceptions. Keep the same session, discovery, trust and explicit confirmation boundaries. No trial runs, agents, dependency resolution, cost estimates, budget, submission, recovery or prompt changes.

## Design

- Core: reuse `compileWorkflowScript` and the Acorn tree from `assertNoDynamicImport` (masked metadata, strict async wrapper). Never evaluate the script. Keep runtime admission unchanged. Only diagnose a direct, unshadowed call in the first executable top-level statement (bare, awaited or returned) with missing or demonstrably wrong literal arguments to `agent`, `parallel` or `pipeline`. Skip uncertain control flow, spreads and dynamic values; prefer missed errors to blocking valid code.
- CLI `acpAgent.ts`: keep literal extraction and existing shape scan. Replace raw metadata exceptions with a constant. Add optional `preview.error` codes to ACP and SDK definitions only on failure; never include frames, arguments or paths in diagnostics. Existing source detail fields remain unchanged. Use the existing scan to report the launch gate’s clock and random violations as `determinism`. Flag fan-out or loops as advisory only. Scripts above the 8 KB synchronous preview limit (including metadata) omit `preview` (skipping shape scan, preflight and preview-bundled `defaultModels`) while keeping `meta` and `inputs` intact.
- Web Shell `WorkflowRunPreview` and a localized diagnostic component: known errors replace confirmation; unknown or absent codes do not. Keep input validation and legacy capability fallback. Site counts and warning thresholds are not forecasts.

## Risks and acceptance

A file may change after reading. Static checks cannot predict execution; runtime remains authoritative. Unit tests cover compilation, invalid literals, uncertainty, privacy and compatibility. Isolated Chromium must see zero starts before confirmation and one successful explicitly confirmed offline workflow. No open questions.
