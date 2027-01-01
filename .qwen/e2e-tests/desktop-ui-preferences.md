# Desktop UI preferences across ports

[Issue #23449](https://github.com/QwenLM/qwen-code/issues/23449) · [Design](../../docs/design/desktop-ui-preferences.md)

1. In an isolated Desktop profile, open a session and record the loopback port. Select Large (115%), wide chat and a non-default theme preset. Enable Care Mode and leave it on, collapse a session group and open the Files panel.
2. Open a live preview with a disposable query marker. Refresh the same window. Both tabs should still exist. The marker should be absent from the UI preferences in the desktop state file.
3. Quit the app normally, relaunch it on another port and revisit the session. Expect Care Mode still on — which is the only discriminating check here, since a missing care-mode entry also reads as off — and with it the text at 130% rather than the chosen 115%, because Care Mode floors the scale at `CARE_MODE_MIN_FONT_SCALE`. Expect wide chat, the chosen preset, the group collapsed and Files restored too. The live preview should stay closed. Before the fix, the new port starts with default settings.
4. Disable Care Mode and confirm the text drops back to 115%. Then reset the remaining choices, quit and relaunch again. Expect defaults, Care Mode included. Confirm another loopback preview frame cannot read or change desktop preferences, and an ordinary browser on a fresh port still starts with independent settings.
