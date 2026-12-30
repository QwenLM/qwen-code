[简体中文](web-shell-artifact-html-preview-workbench.zh-CN.md) | [English](web-shell-artifact-html-preview-workbench.md)

# Web Shell HTML Artifact Preview Workbench

## Problem and current state

HTML workspace artifacts currently render through `HtmlArtifactPreview` in `packages/web-shell/client/components/artifacts/ArtifactPanel.tsx`. The content is loaded through the existing workspace-file authority, transformed by `loadArtifactPreviewBody` and `wrapArtifactPreview`, and displayed in an iframe with `sandbox="allow-scripts"` and `referrerPolicy="no-referrer"`. The rendered HTML view now needs local device viewport controls, while source and refresh actions must remain single-owner: `WorkspaceFileBrowser` owns them for its file-browser path; `ArtifactDetail` uses the workbench controls when no outer controls exist.

Users therefore cannot inspect an artifact at common desktop, tablet, and mobile widths without resizing the host window. The existing live `WebPreviewPanel` has similar viewport buttons, but its iframe intentionally uses a different runtime and a broader sandbox; it is not a safe implementation to copy into artifact preview.

## Goals

- Add a compact, keyboard-accessible workbench around rendered HTML workspace artifacts.
- Provide compact Desktop, Tablet, Mobile, and Custom viewport presets with stable viewport state; detailed dimensions remain in the status line.
- Provide a custom viewport width and height, plus a scale control, without allowing the stage to widen the right panel on narrow screens.
- Provide refresh and rendered-preview/source controls only when the outer entry point does not already own them; always provide status that makes the active viewport obvious without hover.
- Preserve the existing large-document source-first behavior and the existing panel-level fullscreen behavior.
- Keep the current HTML loading, resource handling, CSP, iframe sandbox, host ownership, workspace authority, and download behavior unchanged.
- Verify desktop and narrow/mobile layouts in both light and dark themes where the existing test harness supports them.

## Scope boundaries

In scope:

- `HtmlArtifactPreview` and the rendered HTML preview surface in `ArtifactPanel.tsx`.
- `ArtifactPanel.module.css` styles needed for toolbar, stage, custom controls, and narrow layouts.
- Localized labels in the Web Shell catalog for the new controls.
- Focused component tests and a browser regression spec for the new interaction and layout.
- The English and Simplified Chinese design documents and the E2E plan.

Out of scope:

- No `App.tsx` changes, new daemon or backend APIs, workspace library changes, artifact-list changes, or B2 citation changes.
- No changes to `WebPreviewPanel`, published artifact CSP, `loadArtifactPreviewBody`, `wrapArtifactPreview`, or iframe sandbox permissions.
- No browser Fullscreen API and no HTML execution outside the existing sandboxed iframe.
- No persistence of viewport, scale, or source/render state across tab close, session reload, or workspaces.
- No controls for non-HTML artifact types.

## Proposed design

### Preview state

Keep workbench state local to `HtmlArtifactPreview` so it resets when the artifact preview unmounts:

- `viewport`: `desktop`, `tablet`, `mobile`, or `custom`.
- `customWidth` and `customHeight`: bounded pixel values used only by the custom viewport.
- `customWidthDraft` and `customHeightDraft`: editable strings that preserve multi-digit input until blur or Enter commits a bounded value.
- `scale`: a bounded percentage used to scale the rendered frame visually while preserving the selected viewport dimensions.
- `sourceMode`: false for rendered HTML and true for the existing CodeMirror source path.
- `revision`: increments on refresh and causes the preview body/iframe document to be rebuilt through the existing `loadArtifactPreviewBody` path.

Use these viewport sizes:

| Preset  |                        Width |                        Height |
| ------- | ---------------------------: | ----------------------------: |
| Desktop | fit to available stage width | fit to available stage height |
| Tablet  |                       768 px |                       1024 px |
| Mobile  |                       390 px |                        844 px |

Desktop remains fluid. Tablet and Mobile are fixed logical viewports centered when space allows and start-aligned when wider than the stage, keeping every pixel reachable in the horizontally scrollable stage. Custom uses the validated width and height fields. Fixed viewports give the iframe its exact logical width and height: the visible border is drawn on the outer stage frame rather than consuming iframe viewport space. Scale is clamped to a readable range and applied to the stage frame, not to the iframe security context; its transform origin follows the writing direction (`top left` in LTR, `top right` in RTL).

### Toolbar and controls

Render a toolbar above the stage with:

- Four compact preset buttons (`Desktop`, `Tablet`, `Mobile`, `Custom`) using the existing `Button` primitive and `aria-pressed`.
- Custom width/height text drafts appear only for the Custom preset. Multi-digit input is preserved; blur or Enter commits a numeric value and clamps it to the allowed range.
- A scale control with a labeled range input and a visible percentage remains in the compact toolbar.
- Refresh and Preview/Source actions render only when the caller does not own them. `WorkspaceFileBrowser` passes both controls as hidden because its top bar owns source/refresh and supplies `source`/`version`; preview-only attachment tabs hide the workbench source action because the attachment preview button owns the source toggle, while refresh remains local to the workbench; `LargeDocumentPreview` hides the workbench source action while its full-preview toggle owns source; `ArtifactDetail` keeps the workbench controls. Refresh only changes the local revision; it does not change the content-loading authority or HTML wrapper.
- A concise status line naming the active viewport and scale so the state is available without hover.

On narrow screens the toolbar wraps into rows, controls retain touch-sized targets, and the stage owns horizontal overflow. The stage is a focusable `region` (`tabIndex={0}`, labelled by the viewport label) so keyboard users can pan wide previews, including in WebKit. The panel itself must remain within the viewport. Directional layout uses logical properties where CSS positioning is needed.

The existing `RightPanelShell` fullscreen control remains the only fullscreen entry point. The workbench does not create a second fullscreen surface.

### Rendered stage

Keep the existing `RenderedHtmlPreview` document construction and iframe attributes. Add only an outer stage that controls layout and visual scale. The iframe remains `sandbox="allow-scripts"`, has `referrerPolicy="no-referrer"`, and receives `srcDoc={wrapArtifactPreview(...)}`. Refresh rebuilds the same safe document path. Source mode unmounts the rendered iframe and uses the existing `FileArtifactPreview`; it never executes HTML.

Large HTML files continue to use `LargeDocumentPreview`: source is shown by default, and the existing full-preview action enters the workbench only after the user opts in. Non-HTML dispatch is unchanged.

## Design decisions and rationale

1. **Keep state local instead of extending `ArtifactPanelTab`.** The requested controls are preview-session affordances, not session/workspace state. Local state avoids changing `App.tsx`, tab contracts, persistence, or unrelated panel consumers.
2. **Reuse the existing safe preview pipeline.** Device controls are presentation-only. Reusing `loadArtifactPreviewBody`, `wrapArtifactPreview`, `sandbox="allow-scripts"`, and `referrerPolicy="no-referrer"` prevents the live preview sandbox from being accidentally copied into artifact preview.
3. **Use a scrollable stage rather than widening the panel.** A 768px or 390px logical frame must remain inspectable inside a drawer or narrow host viewport without causing horizontal overflow in the panel shell.
4. **Use explicit labels and status, not icon-only controls.** Device and mode state are decision-relevant and must remain understandable for touch, keyboard, and screen-reader users.
5. **Use an outer CSS scale.** Scaling the frame does not modify HTML content, CSP, iframe origin, or navigation behavior. The logical viewport dimensions remain available to the document while the user can fit the preview into the panel.

## Affected files

- `packages/web-shell/client/components/artifacts/ArtifactPanel.tsx`
- `packages/web-shell/client/components/artifacts/ArtifactPanel.module.css`
- `packages/web-shell/client/components/artifacts/HtmlArtifactPreviewSurface.tsx`
- `packages/web-shell/client/components/artifacts/HtmlArtifactPreviewWorkbench.tsx`
- `packages/web-shell/client/components/artifacts/html-preview-workbench-messages.ts`
- `packages/web-shell/client/components/artifacts/html-preview-workbench-messages.transcript-stub.ts`
- `packages/web-shell/client/components/artifacts/HtmlArtifactPreviewWorkbench.test.tsx`
- `packages/web-shell/client/i18n.tsx`
- `packages/web-shell/client/i18n-zh-cn.ts`
- `packages/web-shell/client/i18n-zh-tw.ts`
- `packages/web-shell/client/i18n-ru.ts`
- `packages/web-shell/client/i18n-ar.ts`
- `packages/web-shell/client/i18n-ja.ts`
- `packages/web-shell/vite.lib.config.ts`
- `packages/web-shell/client/e2e/web-shell.artifact-html-preview.spec.ts`
- `docs/design/web-shell-artifact-html-preview-workbench.md`
- `docs/design/web-shell-artifact-html-preview-workbench.zh-CN.md`

Interactive workbench copy lives in `html-preview-workbench-messages.ts` with an empty `.transcript-stub.ts` wired into `TRANSCRIPT_STUBS` in `vite.lib.config.ts`, so every supported locale catalog receives full translations while `--mode transcript` HTML exports stay within their bundle budget.

## Constraints and risks

- The implementation must not add `allow-same-origin`, `allow-forms`, external `src`, network permissions, or a new CSP.
- Refresh must abort stale preview loads through the existing effect cleanup and must not bypass the stat/version checks in `useWorkspaceFileContent`.
- Custom dimensions and scale must be bounded to avoid unusable, zero-sized, or unexpectedly huge layout boxes.
- A fixed frame must not cover the toolbar, host panel close/fullscreen controls, or keyboard focus ring.
- Source/render toggling must unmount the iframe when source is selected so previous HTML scripts do not remain active.
- The existing panel fullscreen dialog and focus containment are outside the workbench and must remain unchanged.
- Visual tests may be sensitive to fonts and browser viewport; assertions should focus on accessible state and geometry invariants rather than exact pixels.

## Validation plan

1. Add focused component coverage for default state, preset changes, custom validation, scale, refresh, source/render toggling, and iframe security attributes.
2. Add browser coverage that opens an HTML workspace artifact, exercises desktop/tablet/mobile/custom controls, checks no panel-level horizontal overflow at 320px and 390px, and verifies English and Simplified Chinese labels.
3. Preserve existing artifact, source, large-document, host ownership, and non-HTML tests.
4. Run focused Web Shell tests, formatting, lint, typecheck, build, bundle, and the browser regression spec against the local build.
5. Inspect the final diff and verify the workbench in desktop and narrow layouts; publish head-bound UI verification evidence outside the PR branch and do not register a watch.

## Acceptance criteria

- A rendered HTML artifact exposes Desktop, Tablet, Mobile, and custom viewport controls with accessible active-state semantics.
- Custom width/height and scale visibly affect the preview stage while keeping the right panel within the host viewport.
- Refresh reconstructs the preview through the existing safe wrapper and does not change iframe sandbox or CSP behavior.
- Preview/source mode is explicit; source mode has no executable HTML iframe.
- Existing large-document behavior, non-HTML renderers, panel fullscreen, host ownership, and workspace authority remain unchanged.
- The toolbar and stage are usable by keyboard and touch and do not clip or overlap at 320px, 390px, desktop, or fullscreen panel sizes.
- Focused tests, Web Shell typecheck/lint/format, build, bundle, and the targeted browser regression are run with results recorded in the E2E plan.

## Open questions

None for this slice. Viewport state is intentionally temporary and resets when the HTML preview unmounts.
