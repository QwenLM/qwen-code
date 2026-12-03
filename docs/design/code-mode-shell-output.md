# Shell results in Code Mode

[English](code-mode-shell-output.md) | [简体中文](code-mode-shell-output.zh-CN.md)

## Contract

A nested shell call returns combined process output in `output` and its numeric exit status in `exit_code` when available. JavaScript can parse complete JSON output directly. Empty output stays empty. The shell runner keeps its existing text decoding and terminal formatting rules. A process that exits normally can return a nonzero code. Launch errors, timeouts, cancellation and denied tools continue to reject. A background launch provides a task ID and output file for subsequent inspection.

A cell can check the exit code and truncation flag before parsing JSON.

```js
const result = await tools.run_shell_command({
  command: 'node -p "JSON.stringify({count: 2})"',
});
if (result.exit_code === 0 && !result.truncated) {
  text(JSON.parse(result.output).count);
}
```

## Delivery

The shell supplies process data and model notices separately. Both the core scheduler and the ACP dispatcher apply the result after permissions, hooks and output limits. A shortened result signals truncation and retains available recovery information. Direct shell clients keep their formatted receipts. The existing artifact reminder decision runs for each command.

## Verification

Parse JSON directly, inspect empty and combined output, check a completed nonzero command and a denied or timed-out call, and inspect background task metadata. Verify the same contract across fresh and persistent JavaScript calls.
