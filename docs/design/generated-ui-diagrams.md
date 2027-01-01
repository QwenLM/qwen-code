# Technical diagrams in Generated UI

[English](generated-ui-diagrams.md) | [简体中文](generated-ui-diagrams.zh-CN.md)

## Scope

Two request paths are easier to compare when corresponding stages line up. The [writer guidance](../../integrations/generated-ui/skills/generated-ui/SKILL.md#technical-diagrams) recommends diagrams when relationships benefit from illustration and keeps simple explanations in text. The summary must convey the key differences on its own. Whether a model chooses a card depends on the prompt and provider.

## Rendering and interaction

- `gu-compare` places two articles side by side above 600 px. Where supported, CSS subgrid aligns the headings, `gu-flow` lists and optional notes. At 600 px and below the columns stack. Decorative SVG strokes use only space left within the 512-element limit.
- `gu-tabs` pairs buttons and sections by position. The renderer handles clicks and keyboard navigation locally. Selection belongs to one live view. A stable section ID preserves the selected topic across a complete redraw. Without an ID, only a surviving node keeps its identity. When the bar returns, a focused field takes priority over the previous selection.
- The renderer checks event delivery in the script-disabled frame and checks button visibility after fitting its height. If events are blocked, the counts differ or no button is reachable, sections remain readable. Expanding one group can change another bar's visibility. During the final height checks, each affected group expands at most once to avoid resize loops. A retained view expands its sections when interaction stops.
- The tool schema, sandbox permissions and saved state remain unchanged. Reopening a card starts a new selection.

## Verification

Use the [browser replay](../../integration-tests/generated-ui-acceptance/replay.test.ts) to check row alignment, keyboard navigation, filter updates, typing through a resize, height-dependent styles and runtime errors. In a WebKit frame that blocks events, verify that both sections of the example remain visible. Verify that switching topics sends no model request and that decorative paths yield to authored content.
