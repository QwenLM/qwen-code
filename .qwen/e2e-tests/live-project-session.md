# Project-bound Live Voice (#20136)

Use a browser with a microphone, configured Live provider and normal permission prompts. Run sequentially because the audio host is exclusive. Start the baseline with `qwen serve --port 4178` and the built version with `node dist/cli.js serve --port 4179` after `npm run build` and `npm run bundle`. Use separate disposable workspaces and stop each daemon after testing.

1. Baseline: open an existing project chat A. Standalone Live does not continue A. On the new version choose the current chat. Switch to chat B while connecting. Ask for a phrase previously entered only in A and the current directory. Verify the answer, task and reply belong to A and no new execution chat appears.
2. Request a change requiring confirmation. Deny it in A. Verify no change occurred. Hang up and send a typed prompt in A; it must still work.
3. Close the target workspace before handoff. Verify the request fails without creating a replacement chat or sending to B.
4. Reopen A and choose a separate call. Confirm independent Live behavior and no new turn in A. Repeat with an older daemon: no binding option should be shown.
5. Start a new project chat. Open Live Voice before sending the first message, including with an unsent draft. Check the first-message notice on desktop and from the mobile menu. No microphone request, call or session should start. Send a message and reopen Live Voice. Verify both choices appear and only an explicit separate call creates a Live conversation.
