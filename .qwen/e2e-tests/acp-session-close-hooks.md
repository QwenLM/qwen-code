# ACP explicit close and SessionEnd (#23191)

Use the locally built CLI with a temporary home and workspace. Set a dummy
OpenAI-compatible model pointing at a closed loopback port. No prompts or
external credentials are needed. Configure a SessionEnd command hook that
appends session_id and reason from stdin to a log outside the workspace.

1. Run `node dist/cli.js --acp`, send `initialize` (protocol 1) and
   `session/new`. Save the returned ID and close stdin. Check that exactly
   one entry for that ID has reason `prompt_input_exit`.
2. Start a fresh process and repeat the handshake. Send `session/close`
   for the new ID. On receipt of the response, the log must contain one
   event for that ID with reason `other`. Close stdin and confirm that the
   count for this ID is still one. Ignore bootstrap events for other IDs.
3. Create two sessions over one connection and explicitly close only the first.
   The second must receive its sole event at EOF with reason `prompt_input_exit`.
4. Repeat step 3 with `qwen/control/session/close` using just the session ID,
   then with `cancelReason: "user"` and a daemon drain timeout. Both must fire
   once, including when the user requires an idle session. A daemon cleanup
   with only a drain timeout, an automatic idle close, and strict retirement
   must close without firing the hook.
5. In the CLI close-session suite, overlap a pending hook with disconnect,
   and use a fake clock to check the 30-second limit on an unresponsive hook.
   Verify disabled and unregistered hooks do not run. During shutdown, a hook
   that resolves on abort must still produce a timeout warning.
