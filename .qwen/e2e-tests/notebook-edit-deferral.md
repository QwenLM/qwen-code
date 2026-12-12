# Notebook editing through deferred tools

Run the CLI against a local OpenAI-compatible fixture that records chat completion requests. Start with an isolated settings directory and a notebook containing a Markdown cell with a stable cell ID. Use the installed `qwen` to check the baseline and run `node dist/cli.js` after building and bundling the branch for the same scenarios.

| Settings | Expected first model request |
| --- | --- |
| Default | The deferred catalog lists `notebook_edit` by name. The tool array includes `tool_search` and `tool_call` and omits the notebook editor schema. |
| `tools.eager: ["notebook_edit"]` | The notebook editor remains in the deferred catalog. |
| `tools.visible: ["notebook_edit"]` | The tool array declares `notebook_edit` for direct invocation. |
| `tools.toolSearch.enabled: false` | The tool array declares `notebook_edit` and omits both bridge tools. |
| `tools.toolSearch.threshold: 100` with the fixture's normal context window | The deferred schemas fit the budget and the tool array declares `notebook_edit`. |

With default settings, have the fixture return a `read_file` call, then `tool_search` with query `jupyter`, then `tool_call` targeting `notebook_edit` with the observed cell ID and new source. Check that the search returns the notebook schema, the tool array stays identical across requests, and the target cell is updated on disk.

On macOS with Node 22, the installed Qwen Code 0.29.4 declared the notebook editor on its first request. The rebuilt CLI passed all five request checks. The default edit completed in four model requests with identical tool arrays, and the cell source was updated on disk.

For the live-model regression cases, run `QWEN_SANDBOX=false npx vitest run --root ./integration-tests cli/notebook-edit.test.ts` after bundling. Both cases should invoke the notebook editor after reading and searching. The replacement clears stale execution state, and insertion and deletion preserve the untouched code cell.
