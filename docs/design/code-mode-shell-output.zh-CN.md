# Code Mode 中的 Shell 结果

[English](code-mode-shell-output.md) | [简体中文](code-mode-shell-output.zh-CN.md)

## 接口

嵌套 Shell 调用的 `output` 包含进程合并输出，有退出码时通过 `exit_code` 返回。JavaScript 可以直接解析完整的 JSON 输出。空输出保持空字符串。文本解码和终端格式处理沿用 Shell 执行器的已有规则。进程正常退出时可以返回非零退出码。启动错误、超时、取消和权限拒绝仍会使调用失败。后台启动返回任务 ID 和输出文件，供后续检查。

例如，先检查退出码和截断标记，再读取命令返回的 JSON。

```js
const result = await tools.run_shell_command({
  command: 'node -p "JSON.stringify({count: 2})"',
});
if (result.exit_code === 0 && !result.truncated) {
  text(JSON.parse(result.output).count);
}
```

## 传递过程

Shell 分别提供进程数据和给模型的提示。核心调度器与 ACP 调度器在权限检查、钩子和输出限额生效后返回结果。输出被缩短时附上截断标记，并保留可用的恢复信息。直接调用 Shell 的客户端沿用已有回执。每条命令仍执行原有的制品登记提醒判断。

## 验证

直接解析 JSON，检查空输出和合并输出、正常退出的非零状态、拒绝或超时的调用，以及后台任务元数据。在独立和持久化两种 JavaScript 运行时中验证同一接口。
