# Local Managed 团队模式 — S1

[English](managed-local-team.md) | [简体中文](managed-local-team.zh-CN.md)

## 问题与范围

本地网关目前统一以 `local-user` 签名。S1 为每个实例提供稳定的初始管理员，不提供多人登录。现有浏览器令牌代表该管理员，不可共享，也不要通过代理把预览版开放给其他用户。密码、用户管理、角色授权、工作区授权与执行隔离不在 S1 范围内。

## 设计

`qwen serve --managed --team` 只启动 Managed，采用 trusted-local 启动限制。禁止 Channels、Worker Gateway 与非回环监听。默认目录为 Qwen 主目录下的 `managed-local-team`。启动器拒绝双向切换目录模式，包括重置之前。使用新目录，不迁移个人数据。

`packages/serve/src/managed-local-state.ts` 在现有私有状态锁内原子写入版本 2，旧版启动器会拒绝。个人状态保持版本 1。团队用户目录包含唯一的 UUID 身份、唯一的小写用户名、ADMIN/MEMBER 角色和启用标记。首位用户为已启用的初始管理员。`managed-local-serve.ts` 使用该身份和实例租户签名，不接受浏览器指定身份。S2 必须先把单一主体改成逐请求认证选人，再开放成员接入。

`qwen daemon restart` 根据发现记录回放 `--team` 和原数据目录，停服前核对团队标记与私有状态。若旧记录缺少团队目录的标记，请使用原 `qwen serve --managed --team` 参数手动重启。显式关闭 Managed-only 模式与 `--team` 冲突。

手动更新和故障恢复时保留原团队启动参数，包括自定义的 `--managed-data-dir`。团队模式不支持 `--reset-local-storage`。不指定目录的重置操作会作用于个人数据，因此团队恢复提示中不能包含该命令。

在团队模式下，`--open` 和 `--open-with-auth` 会将登录链接交给浏览器。如果浏览器不可用或启动失败，CLI 不在终端输出带认证信息的链接或浏览器错误详情。个人模式保留手动打开链接的回退行为。

## 验收

验证 CLI 帮助和非法组合、重启身份稳定、拒绝损坏的用户目录及模式不匹配且不重置数据、回环限制、网关签名身份和个人启动行为不变。

在两种目录并存时检查恢复和更新提示。分别检查浏览器启动成功、启动失败和不可用时的标准输出与标准错误。
