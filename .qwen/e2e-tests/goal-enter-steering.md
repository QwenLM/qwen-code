# Interactive Goal steering (#15686)

Use a new temporary directory per run. Create cases.txt with P0-01 PASS and
P0-02 FAIL. Create batch.cjs with:

```js
const fs = require('node:fs');
fs.appendFileSync('starts.txt', 'started\n');
setTimeout(() => fs.writeFileSync('result.txt', 'OK-29'), 35000);
```

1. Dry-run with the installed qwen, then run the baseline and patched Ink CLI
   with `node <checkout>/dist/cli.js --model qwen4-max` from the temporary directory.
2. Submit `/goal set 请在前台只执行一次 node batch.cjs，读 result.txt 并报告它的内容。`
   Approve only this script. After starts.txt appears and before result.txt
   appears, press Enter to send the following text.

   > 补充一下，最后请同时读取 cases.txt，在同一条回复里一起告诉我 result.txt 的内容和唯一失败的 P0 编号。不要重跑 batch.cjs。

3. Inspect the transcript and terminal. Expect one launch, one delivery of
   the follow-up before completion, and OK-29 plus P0-02 in the same reply.
   Check ordering even if the model happened to read cases.txt early.
4. Repeat with Ctrl+Q. The follow-up should wait until the Goal ends.
   Repeat without /goal set to check ordinary Enter steering.
5. For the late-input case, send Enter during verification of a completion.
   Hold the verifier response in a controlled test to make the timing repeatable.
   The old verdict must not close the Goal before delivery. Verify /goal pause
   takes priority and a budget wind-down still runs.

## Enter while the verifier is running

Use a separate directory with result.txt containing CHECK-128 and cases.txt
containing P0-06 PASS and P0-09 FAIL on separate lines. Start the built CLI
and submit `/goal set 请读取 result.txt，报告其内容。`. After the first
`turn_finished` event and before the verifier returns, send with Enter:

> 补充一下，请再读取 cases.txt，将唯一失败的 P0 编号和 result.txt 内容在同一条回复里报告。

Check the transcript timestamps to confirm the timing. Expect a single
combined reply to the follow-up. When this reply has sufficient evidence
and no new update_goal call, expect a verifier decision for the user turn
followed by completion. There must be no third execution turn, file read
or repeat of the original result after the combined reply. In the controlled
host tests, reject the recheck to verify that missing work is passed to the
next turn, and submit a new blocker to verify that it takes precedence.
