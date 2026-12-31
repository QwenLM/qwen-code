# Web Shell：保留快照的工作树首次发送

[English](web-shell-hibernate-send.md) | [简体中文](web-shell-hibernate-send.zh-CN.md)

## 边界

404 或离线不能证明存在保留快照。S3 把编辑器接入 S1 的手动恢复路径。S2 负责历史，S5 负责失败文案。只有 Provider 确认工作区休眠冲突且支持恢复时，才能进入自动恢复。

## 决策

`useRetainedWorktree` 在手动恢复和发送之间共享一把锁。每个休眠目标同步消耗一次自动尝试机会，不因重新渲染重置。返回 `false` 让 `useComposerCore` 保留文本和附件。按分页查找目标工作区中匹配的活跃会话，要求存在 `worktreeRemoved.archiveKey` 且 `canRestore` 为真。失败或结果不明时需显式核实，不能再按一次 Enter 就重试。

`restoreWorktreeSession` 返回尚未绑定的客户端。接管前拒绝工作区、会话、检出路径不符或缺少 `persisted-v1` 归属证明的结果。不覆盖冲突，不创建其他会话。`loadSession` 可能早于 React 提交完成，因此要等已连接的渲染确认恢复客户端 ID 且编辑器可写。导航（包括切走再回来）、卸载或修改草稿均取消续发。

先消耗续发机会，再把原参数一次性交给最新的 `submitComposerInput`。同步接受时按编辑器约定确认；延迟准入自行确认。接受前不清理附件。失败用已有错误回调，手动恢复不重放草稿。

## 验收

Hook 和编辑器测试覆盖缺证明、切换、编辑和结果不明。`web-shell.hibernate-send.spec.ts` 通过受控 HTTP 响应验证生产 App 和 Provider：重复 Enter 只恢复一次，使用恢复后的客户端 ID 发送一次携带原文件的 prompt。冲突保留文本和文件，切换会话后释放过期客户端且不发送。真实休眠检出还需确认主树不变。
