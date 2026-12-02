# Persistent Code Mode

[English](persistent-code-mode.md) | [简体中文](persistent-code-mode.zh-CN.md)

## Scope

The `tools.mode` setting selects one of three modes. In `direct` (the default), the model calls tools directly. In `code_mode`, each `exec` call starts a fresh JavaScript sandbox. In `repl`, the main conversation keeps JavaScript objects, functions and lexical bindings between calls. Subagents use their own filtered tools and a fresh sandbox per call in either JavaScript mode.

Each settings file resolves its mode before the usual scope precedence is applied. An explicit `tools.mode` wins within its file. A legacy `tools.codeModeOnly` value of `true` selects `code_mode`, or `repl` if the same file also sets `tools.codeModePersistent` to `true`. A legacy value of `false` selects `direct`.

## Runtime and ownership

Prime Agent runs cells in one Python namespace and routes kernel requests through its host. Fibona's Node experiment reuses one evaluator context and admits one external cell at a time. Qwen Code applies those choices to its existing QuickJS host. [Prime Agent kernel](https://github.com/PrimeIntellect-ai/prime-agent/blob/e955fba0803be8450ade01644e3d8082052ae763/prime-agent-runtime/src/rlm/repl.py) · [Fibona evaluator](https://github.com/FibonaAI/fibona-agent/blob/f3a007fb6316572fafeca3bbc8bb27b68ad0f55a/experiments/repl_agent/node/repl.js)

The session Config owns a lazily started child. Cells run sequentially in a shared QuickJS global scope with top-level await. Use `text()` or the existing media helpers for output and `exit()` for an early exit. Use assignment to update an existing `let` binding. JavaScript errors may leave earlier mutations in place. A standalone `.reset` cell clears bindings while preserving chat history. Loading a session, shutting down, cancelling a running cell or losing the host also discards its in-memory state. Resuming from disk starts a new evaluator.

## Tool calls and verification

The default main-session REPL system prompt shows two calls on the same JSON file. The first reads and parses the file into `rows` and prints the total count. The second filters the retained rows and prints the error count.

On resume, the first new main-session model request explains that bindings from restored history are unavailable. The notice is scoped to the new evaluator, including a reload of the same session ID. Fresh sessions and context compaction do not trigger it. The persistent `exec` description shows how to retry an awaited initializer with a top-level `var` of the same name.

After successful main-session compaction, including fast compaction, the model can reuse bindings from the live JavaScript runtime. The request includes a names-only reminder capped at 200 identifiers and 4,096 UTF-8 bytes for the list, with an omitted count. The evaluator supplies global names and initialized top-level lexical declarations, including destructuring. After a failed cell, the inventory can omit a lexical name that shadows an existing global property when confirming it could invoke a getter. Resetting or replacing it clears the reminder. A fresh or empty runtime contributes no list. [Prime Agent compaction notice](https://github.com/PrimeIntellect-ai/prime-agent/blob/e955fba0803be8450ade01644e3d8082052ae763/crates/pa-core/src/session_engine/ipython_state.rs#L116-L226)

The registry describes the selected evaluator. Each invocation supplies its current tool binding plan and audited dispatcher. Pending tool calls and timers end with their cell. Source, CPU, memory, media and output limits still apply. Filesystem and network operations go through registered tools.

Verify that an awaited result and a closure survive across calls, errors preserve usable bindings, concurrent calls serialize, removed tools cannot be invoked through retained references, and a second session starts empty. Check fresh Code Mode, session cleanup, cancellation, media and the shipped CLI entry point.
