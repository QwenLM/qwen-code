# Measured context after a directory change

Use a temporary home and project. Route `qwen serve` to a loopback OpenAI-compatible streaming stub with model `qwen3-coder-plus` and a dummy key. Record the system message and return a distinct positive prompt count for each main request. Ignore side queries.

1. Write `请始终使用中文回答并提供可复现的示例。` followed by a newline 32 times to the project's `QWEN.md`. Create a subdirectory with different instructions.
2. Create a session, send a prompt and wait for completion. Read `GET /session/:id/context-usage?detail=true`. The total must match the stub. The project file alone should match 448 tokens from the Qwen3 vocabulary without added special tokens.
3. Replace the project instructions and switch to the subdirectory via `POST /session/:id/cd`. Before sending a prompt, verify that the last total and instruction rows still match step 2. The summary must report the same category totals as the detail response.
4. Send another prompt. Verify that the new request carries the changed files and that the panel now reports their counts. Repeat with a response that omits usage and verify that the last measured input is retained.
5. Stop both local servers and discard the temporary workspace.
