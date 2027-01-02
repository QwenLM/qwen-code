# Expand completed steps at the end of a conversation

1. Open a conversation with enough history to scroll. At the bottom, locate the latest completed turn with intermediate text and tool calls.
2. Expand the summary. The button should stay at the same viewport position as the details appear beneath it. The final answer should stay below the new details throughout the transition.
3. Collapse and reopen the steps, then activate the button with the keyboard. Each action should preserve the reading position within the available scroll range.
4. Repeat with a narrow touch viewport and with a history long enough to activate virtualization.

The Chromium regression in `client/e2e/web-shell.turn-header.spec.ts` replays a two-turn conversation and measures the summary position over successive frames.

On the Web Shell bundled with the installed Qwen CLI (0.28.3-preview.3), the summary moved up 366 CSS pixels when expanding a two-turn replay at the bottom on desktop.
