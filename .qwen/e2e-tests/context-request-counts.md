# Measured context after a directory change

Use a temporary home and project. Route `qwen serve` to a loopback OpenAI-compatible streaming stub with model `qwen3-coder-plus` and a dummy key. Record the system message and return a distinct positive prompt count for each main request. Ignore side queries.

1. Write `请始终使用中文回答并提供可复现的示例。` followed by a newline 32 times to the project's `QWEN.md`. Create a subdirectory with different instructions.
2. Start the server in the project. Send `POST /session` with `{"approvalMode":"default"}`. Use the returned `sessionId` for `:id` and send the returned `clientId` in the `X-Qwen-Client-Id` header on subsequent requests. Subscribe to `GET /session/:id/events`.
3. Send `POST /session/:id/prompt` with `{"prompt":[{"type":"text","text":"Say hello"}]}`. HTTP 202 confirms admission. For each prompt, wait for the `turn_complete` event matching the returned `promptId` before reading `GET /session/:id/context-usage?detail=true`. The total must match the stub. The project file alone should match 448 tokens from the Qwen3 vocabulary without added special tokens.
4. Replace the project instructions and switch to the subdirectory via `POST /session/:id/cd` with `{"path":"<absolute path to subdirectory>"}`. Before sending a prompt, verify that the last total and instruction rows still match step 3. The summary from `GET /session/:id/context-usage` must report the same category totals as the detail response.
5. Send another prompt. Verify that the new request carries the changed files and that the panel now reports their counts. Switch from default to auto with `POST /session/:id/approval-mode` and `{"mode":"auto","persist":false}`. Check that the response reports `previous: "default"` and `mode: "auto"`. Omit usage on the next response and verify that the previous measured total and details are retained. Return usage again and verify that both update together.
6. Stop both local servers and discard the temporary workspace.
