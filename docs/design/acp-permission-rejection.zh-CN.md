# ACP 工具权限拒绝反馈

[English](acp-permission-rejection.md) | [简体中文](acp-permission-rejection.zh-CN.md)

## 范围

[Issue #12055](https://github.com/QwenLM/qwen-code/issues/12055) 希望模型能了解用户拒绝工具的原因。ACP 客户端可在已有权限响应中附带反馈。当前轮次仍然停止，下一次提示可使用历史记录中的取消结果。客户端输入控件与同轮重试另行处理。

## 传输格式

在[权限响应](../developers/daemon/04-permission-mediation.md#acp-transport-vote-response-format)中使用可选的命名空间字段。

```json
{
  "outcome": { "outcome": "cancelled" },
  "_meta": { "qwen-code/rejectionReason": "Keep the workspace read-only." }
}
```

客户端也可选择已提供的 `cancel` 选项。命名空间字段优先于旧字段 `rejectionReason`。批准时忽略反馈。将换行和制表符合并为空格，去除 ANSI 序列、控制字符和双向文本控制符，修剪首尾空白后最多保留 1024 个 Unicode 码点。忽略空值和非字符串。

## 归属与传递

先检查投票者资格。达成共识时优先使用决定票的理由，缺失时采用同选项首个合格理由。理由仅归属对应父调用，超时重建结果时仅追加一次。守护进程超时或会话关闭不能误报为用户主动拒绝。反馈属于历史记录中可见的不可信用户输入，审计回调、审计环形缓冲区和已决请求缓存均不保留反馈。

## 验证

运行桥接往返、投票仲裁、CLI 批量拒绝和提示历史测试。确认取消结果只包含一次理由，同批其他工具不受影响，下一次提示能读取结果且被拒绝的工具没有执行。
