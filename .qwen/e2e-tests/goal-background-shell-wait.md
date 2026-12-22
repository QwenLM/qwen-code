# Interactive Goal waiting for a background shell

Use a fresh directory per run and create `job.cjs` with the following content.

```js
const fs = require('node:fs');
fs.writeFileSync('started.txt', String(Date.now()));
setTimeout(() => {
  fs.writeFileSync('done.txt', 'PASS-617');
  console.log('PASS-617');
}, 60000);
```

1. Launch the interactive CLI and submit the prompt below. Approve only the single job invocation.
2. Check the session transcript between the launch and the task notification. Expect the worker to request a wait, no synthetic Goal turn, no polling and no no-progress pause.
3. Expect one completion notification, one read of done.txt and a report containing PASS-617. Check that the Goal completes.
4. Repeat without the Goal prefix. Ordinary notification delivery should still work.
5. Repeat with a user message during the wait. The message should be processed without waiting for the process to exit. Repeat and press Esc as soon as the follow-up appears in the transcript, before a second wait. Confirm the Goal pauses and the terminal shows the completion notice without another model request or file read. Repeat with /goal clear.
6. With a controlled shell callback, queue 20 completed workflows while the worker is busy. Finish the shell during the wait turn's journal write, then repeat after the wait permit is queued. Expect the shell payload once before the workflow results, with no dropped-shell summary. Repeat with Ctrl+Q input queued.
7. Have Enter take the waiting turn and complete the Goal while the shell still runs. Queue a cron or teammate message during verification and another after acceptance. Both should be delivered without waiting for the shell to exit.

```text
/goal set 只运行一次 node job.cjs，使用 run_shell_command 的 is_background=true 在后台运行。必须等进程实际结束，核实 done.txt 内容并汇报。等待期间不要重复启动、不要轮询文件或进程，也不要用 sleep 命令。不创建定时任务，不使用 loop_wakeup 或 cron_create。启动后请结束本轮，收到完成通知后再检查结果。
```
