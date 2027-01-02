# 托管工作区悬浮详情

[English](managed-workspace-hover.md) | [简体中文](managed-workspace-hover.zh-CN.md)

## 问题与设计

ManagedWorkspaceNavigation 绕过了守护进程侧栏的详情卡。用 ManagedWorkspaceDetails 包装有标识的工作区标题，复用 WorkspaceDetailsTooltip。保留徽标、菜单、键盘焦点、触屏和门户行为。展示可用目录及本地搜索前的分组会话统计；ManagedSessionsPage 通过 `+` 标识分页未完成。

## 范围与约束

仅打开时加载。对活跃且未阻止的工作区，独立读取托管 Git 状态和工作区扩展目录，有能力探测时先探测 Git。workspaceOverviewModel 在活跃数未知时仅显示目录总数。在线且已绑定的 Personal Worker 仅通过网关读取分支。不借用会话技能、租户频道、上下文用量或守护进程操作。不改协议。

## 工作区统计与操作

独立于 Git 和扩展调用 `status.getSummary({ workspaceId })`。状态存储按可读工作区筛选频道实例。要求唯一工作区匹配且频道记录完整、范围一致，协议适配层保留缺失信息。仅展示配置总数（包括确认的空列表），不从频道生命周期推断连接健康度。会话技能、包内容和上下文用量不能代表工作区技能或上下文文件，继续隐藏。暂不新增统一概览 API：若后续提供这些清单或摘要成本过高，再考虑按工作区授权且字段可选的投影接口。

ManagedWorkspaceNavigation 仅在能力发现的工作区及目录一致时，或使用原有旧版工作区目标时，传入现有 Git 对话框回调。不推断写权限。扩展管理器要求会话：仅选中工作区与选中会话匹配时，通过 ManagedSessionsPage 和 App 打开托管扩展面板。此面板不依赖守护进程的本地项目。Git 恢复焦点时抑制一次详情卡触发。保留工作区菜单作为触屏和键盘的替代入口。Worker 行不使用这些操作。

## 验收

检查精确范围、拒绝及混合摘要、独立响应顺序、键盘焦点恢复和会话或 Git 目标不匹配。

验证悬浮和焦点、筛选和分页计数、Git 不可用、Worker 隔离、关闭或切换范围时取消请求。单项失败不影响其他行。检查原有菜单及窄屏布局。
