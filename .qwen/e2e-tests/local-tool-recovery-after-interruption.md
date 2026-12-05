# Resume a local session interrupted during a tool batch

Use a temporary workspace, enable local chat recording, and keep the transcript across process restarts. Submit two model tool calls in one batch. Let the first append a unique marker to a file. Block the second on a test-controlled signal.

1. Wait until the scheduler reports success for the first call and the second is executing. Flush already queued recording writes while the second call remains blocked. Terminate the fixture process with SIGKILL.
2. Check that the marker exists exactly once. Restore from disk through both the full conversation and the indexed projection. Compare the responses for the original call IDs.
3. On the original baseline, both responses can recommend retrying. With the fix, the first response reports successful execution with unavailable output. The second reports an unknown outcome. Confirm that replaying the session performs no additional append.
4. Repeat in a fresh workspace and release the second call normally. Verify one full result for each call in request order and no synthesized repairs.
