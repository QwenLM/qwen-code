# RFC: Qwen Code Skydive interaction design

[English](skydive-interaction-rfc.md) | [简体中文](skydive-interaction-rfc.zh-CN.md)

Status: Proposed. See the [Skydive architecture RFC](skydive-desktop-rfc.md) for processes, trust boundaries, and model protocols.

## 1. Start from Web Shell

Add a Skydive icon button to the Qwen Desktop Web Shell composer toolbar. Use the existing Web Shell Tooltip to display **Open Skydive** **above** the button on hover and keyboard focus. Enter or Space activates the button. Its accessible name is also `Open Skydive`. Clicking opens native consent. If a session exists, clicking reveals its floating bar. The hotkey reveals the entry or stops the session. Initial authorization and reactivation still start from the desktop button. [Web Shell Tooltip](../../../packages/web-shell/client/components/ui/tooltip.tsx)

The supplied figures give four interaction cues. Figure 1 shows a compact input bar with a microphone, Figure 2 a dedicated close control, Figure 3 a toolbar icon, and Figure 4 a tooltip above it. Use Qwen iconography, colors, and native controls. Keep the close control and microphone status visible, with readable status text when sharing or paused.

## 2. First-run permissions and voice

```mermaid
flowchart TD
  Click["Click Open Skydive"] --> Check{"Realtime WebRTC video model available?"}
  Check -->|"No"| Setup["Open model settings or explicitly choose image mode"]
  Setup -->|"Model available and mode selected"| Explain
  Check -->|"Yes"| Explain["Native consent explains screen and microphone access"]
  Explain --> Screen{"User allows capture and selects displays?"}
  Screen -->|"No"| Block["Stay in setup with retry and close"]
  Screen -->|"Yes"| Mic{"Microphone allowed?"}
  Mic -->|"Yes"| Scope["Confirm sharing, actions, media type, and recipients"]
  Mic -->|"No or skipped"| ScopeText["Confirm the same scope in text mode"]
  Scope --> Start["Open floating bar with microphone off"]
  ScopeText --> Start
```

First-run setup lists **Screen Recording** and **Microphone** and guides the user through them in sequence. Screen capture is required for visible desktop collaboration. If denied, offer retry while capture and input remain off. Default to a validated realtime WebRTC video model. Native consent lists the model and service that receive realtime video separately. Image mode requires an explicit choice and confirmation. If microphone access is denied, the user can continue by typing. Check previously granted permissions without repeatedly opening dialogs. The microphone starts off. A user press starts listening, and a second press stops it. If the selected route lacks enabled voice support, explain why and offer typing. Pause observation during native consent and OS prompts. Start the session only after the user confirms the scope and destination. Revoking screen capture pauses the session. Revoking microphone access stops listening and keeps typing available.

| Platform | Native permission flow                                                                                                                                                                                                           |
| -------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| macOS    | The signed Swift Skydive app initiates system screen recording and microphone authorization and opens relevant System Settings if needed. Explain Accessibility or Input Monitoring separately when required for desktop control |
| Windows  | Use the Windows Graphics Capture system picker for displays, confirming each display in a multi-display session. If the microphone is unavailable, open **Privacy & security → Microphone** and recheck on return                |

[Apple screen capture](https://developer.apple.com/documentation/screencapturekit) · [Apple microphone authorization](https://developer.apple.com/documentation/bundleresources/requesting-authorization-for-media-capture-on-macos) · [Windows screen capture](https://learn.microsoft.com/en-us/windows/apps/develop/media-authoring-processing/screen-capture) · [Windows microphone settings](https://support.microsoft.com/en-us/windows/privacy/turn-on-app-permissions-for-your-microphone-in-windows)

## 3. Floating bar and display switching

After launch, the native bar anchors above the top edge of the visible window under the pointer, initially centered. If space above is insufficient, place it inside the top edge and clamp it to the display's work area. Resolve the target from pointer position and visible z-order, excluding Skydive's own bar and annotation windows. When there is no eligible window, anchor to the top of the display work area. Hide and pause on lock or a protected system surface.

| Event                                                     | Behavior                                                                                                                                                                                                                                                     |
| --------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Drag the floating bar handle                              | Preview only X-axis movement. On release, snap to the nearest **Left, Center, or Right** anchor. Align to the left edge, center, or right edge of the visible target window with a safe inset. Cancelling restores the previous anchor                       |
| Pointer changes window or display                         | Follow after the candidate window or display remains stable for about 150 ms. Preserve the selected alignment. Minor movement within the same window leaves the anchor in place. Recompute scale, work area, and visible window intersection across displays |
| Target changes during drag or text editing                | Keep the latest candidate and relocate after release or the end of editing. Relocation preserves focus and the active session                                                                                                                                |
| Pointer enters an unshared display                        | Follow locally and show **This display is not shared**. Pause input and annotation on that display. The user must authorize additional sharing. Bar position leaves capture scope as authorized                                                              |
| Bar closes, target becomes invalid, or display is removed | Closing stops the session and clears annotations. A lost window or display triggers re-anchoring and discards pending actions for the invalid target                                                                                                         |

Persist only Left, Center, or Right. Use the compact layout for narrow windows, and calculate the anchors against the display work area if necessary. Vertical changes result from window geometry or display switching. Provide keyboard-accessible Left, Center, and Right controls. Use a nonactivating NSPanel on Mac and a nonactivating native window on Windows. Request focus only for explicit text editing and exit that mode when editing ends.

For example, moving the pointer from a browser on display 1 to a document on display 2 brings a right-aligned bar to the document's top-right edge. Existing arrows follow their own bound window. Physical pointer movement triggers takeover as defined by the architecture RFC. After the user explicitly resumes, the executor waits for a validated fresh observation before dispatching input, even if display 2 is already shared.

## 4. On-screen annotation

The model draws through the existing `ink` protocol. The first shapes are `arrow` and `text`. Arrow start and end positions establish a clear direction toward UI. Render labels as plain text and wrap them within available space. Apply safe fixed styling and bound text length and primitive count. Users can clear the session's annotations. Vector rectangles and pressure strokes follow the architecture RFC.

For “Show me the Export button,” the model returns an arrow anchored to the document window and an “Export PDF” label. The engine verifies the current window, display authorization, and source observation, then converts coordinates to window-relative space before rendering. InkTracking recalculates transforms on movement, display changes, or DPI changes, and hides or clips when windows minimize, close, or become occluded. Use an input-transparent overlay. The limit of 32 independent `CanvasWindow` instances still applies. Relocating the control bar leaves existing annotations attached to their original windows.

On Mac, prefer Metal for arrow geometry and use Core Text for glyph layout before Metal composition. On Windows, use DirectComposition with Direct2D/DirectWrite. Enable outbound capture and control only after verifying overlay exclusion so annotations cannot feed back into model observations. Keep annotations away from the bar and consent windows. They cannot serve as consent controls.

## 5. Acceptance criteria

| Scenario                     | Expected result                                                                                                                                                                                                              |
| ---------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Desktop entry                | Hover and keyboard focus show `Open Skydive` above the button. Repeated activation reuses one session                                                                                                                        |
| First-run consent            | Mac guides screen and microphone authorization. Windows uses its system picker and microphone settings. Verify grants, denials, cancellation, and revocation. Typing remains available when only microphone access is denied |
| Single and multiple displays | Dragging yields only Left, Center, or Right. Test windows narrower than the bar, insufficient top space, mixed DPI, pointer jitter on display boundaries, and display removal                                                |
| Scope and anchoring          | The bar follows to unshared displays while upstream scope stays as authorized. Display changes invalidate old coordinates. Dragging and editing do not lead to jumps or focus theft                                          |
| Arrows and text              | Render a real arrow and legible text that follow movement and resizing. Input passes through, annotations stay out of model capture, and closing the session clears the layers                                               |
