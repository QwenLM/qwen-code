# Desktop UI preferences across ports

[Issue #23449](https://github.com/QwenLM/qwen-code/issues/23449) · [Design](../../docs/design/desktop-ui-preferences.md)

1. In an isolated Desktop profile, open a session and record the loopback port. Select Large (115%), wide chat and a non-default theme preset. Enable Care Mode, disable it again, collapse a session group and open the Files panel.
2. Open a live preview with a disposable query marker. Refresh the same window. Both tabs should still exist. The marker should be absent from the UI preferences in the desktop state file.
3. Quit the app normally, relaunch it on another port and revisit the session. Expect 115% text, wide chat, the chosen preset, Care Mode off, the group collapsed and Files restored. The live preview should stay closed. Before the fix, the new port starts with default settings.
4. Reset the choices, quit and relaunch again. Expect defaults. Confirm another loopback preview frame cannot read or change desktop preferences, and an ordinary browser on a fresh port still starts with independent settings.
