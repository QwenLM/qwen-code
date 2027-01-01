# 本地运行资源

[English](local-runtime-resources.md) | [简体中文](local-runtime-resources.zh-CN.md)

状态：已在功能分支实现，尚未合并。

## 问题与范围

本地 Managed 运行态此前只在服务状态面板中展示八条进程样本，既无法关联到工作区或会话，也无法从界面回收。本地 Runtime Worker 是长期驻留的本机进程；个人 Worker 与远端计算节点属于不同概念，继续使用各自的配对控制。

本次改动增加运行资源清单和安全的按需释放，不增加自动空闲回收、常驻 Worker 上限或新的常驻导航入口。工作区级共享绑定和不支持的提供方仍保持只读。

## 设计

### 清单与归属

`GET /managed/local/resources` 在前门经过鉴权，并使用 Harness bearer token 转发到 loopback 内部服务。服务返回本安装内的全部绑定，包含 `id`、工作区信息、公开会话、生命周期状态（`idle`、`busy`、`unknown`、`retired`）、最近活动时间，以及通过验证的本地进程绑定 PID。Runtime Session 行尚未创建时，会话标题通过 Session 隔离键回退关联。

Broker 在查询和释放时都复用本地提供方的进程登记存储，每次都核对请求和句柄。未通过验证的绑定不返回 PID。仅属主可见的会话必须匹配本地用户，Serve 启动器与两处 SQL 判断通过同一份测试数据校验用户标识。响应不暴露私有 provision handle。

界面在客户端分页和排序，按唯一 PID 汇总内存，标记共享进程，默认隐藏已退役条目，并支持搜索、工作区分组、会话跳转以及旧服务下的只读降级。界面遵循现有 Web Shell 响应式与六语言约定。

### 释放围栏与重建

本地 `idle` 条目提供释放操作并可进入批量批次。`external: true` 的 external-workspace 条目在 Broker 绑定通过 `isIdleBinding` 校验时携带 `state: 'unknown'`、`canReleaseExternal: true` 且无 `pid`/`rssBytes`；界面用 `resources.remoteIdle` 标签（英文为 `Idle (remote)`，六种语言均已提供）将其标记为空闲，同时与本地 `Release all matching idle` 计数覆盖的行明确区分。不带 `canReleaseExternal` 的非空闲远程条目只读显示为 `Unknown`，不提供释放按钮，也绝不进入工作区或全局批量批次。释放远程条目会打开独立的 `resources.remoteRelease` 确认预览，不显示内存估算；确认后客户端只发送单元素请求 `ids: ["external/<binding>:<generation>"]`（服务端拒绝任何含 `external/` id 的多元素批量并返回 400），结果行按请求 wire id 精确查找回执，但使用目标自身的 `item.id`（去掉 `external/` 前缀）显示，方便与列表行和搜索对应。Serve 前门接受 1 至 1,024 个互不重复的精确绑定标识，将请求体限制在 128 KiB 内，并对畸形 JSON（400）或超限请求体（413）返回结构化 JSON 错误。其后的 loopback Java 路由依赖经过鉴权的代理，不单独设置请求体大小上限。界面逐项反馈已完成的结果，并将缺失结果视为未知。

本地条目的服务端释放要求绑定处于 READY、未排空、Session 隔离、提供方为 `local-process`，且本机 PID 与 Lease 校验一致；外部空闲释放走 `RuntimeHarnessLifecycle.releaseIdleBinding`，它会剥离 `external/` 前缀、重新核对外部工作区绑定的 `isIdleBinding`，并拒绝带该前缀的非外部目标。在 Session 根锁和绑定锁下，数据库再次确认工作区与会话仍活跃、已有的 Session head 全部处于 OPEN 且无需唤醒，并且不存在活跃 Turn、未结束的工具执行或终端持有、待完成操作、排队或已认领消息、暂存工作以及未释放的 Runtime Session。确认后原子标记为 DRAINING，再走现有持久化 Drain 协议停止。会话历史和工作区文件保留，下一轮对话会重新分配绑定。

物理 Worker 进程池中多个绑定共享进程时，只注销当前绑定的上下文。只有进程池记录剩余占用数为零后才回收物理进程；仍有活跃兄弟绑定则保持进程存活。恢复出的离线 Worker 使用带 `closeIfEmpty` 的注销协议。客户端输入不直接指定 PID。

## 风险与限制

清单中的空闲状态只是提示，权威复查在 Drain 事务中完成。本地未知、忙碌以及工作区级共享资源会被跳过；external-workspace 条目的清单 `state` 保持 `unknown`，空闲性由 Broker 的 `isIdleBinding` 检查给出（`canReleaseExternal`），非空闲远程条目保持只读。内存估算使用采样 RSS，并在进程仍被其他绑定占用时排除该进程。服务端顺序处理整个批次，共用 50 秒等待时间，以便在前门 60 秒超时前返回部分结果。时间耗尽后停止提交新任务，已受理的 Drain 仍可能完成。同步检查可能延迟响应。自动回收和跨提供方释放不在本次范围内。

## 验证与验收

验收需要 Web Shell、Serve、Broker、持久化和物理 Worker 进程池的聚焦测试，两套 Checkstyle，MySQL 空闲 Drain 集成测试，TypeScript 文件体积门，以及桌面、平板和手机尺寸的真实浏览器检查。真实服务场景必须覆盖两个工作区共享一个进程池 Worker、一个会话忙碌时释放另一个空闲绑定、释放全部空闲绑定、最后一项释放后进程退出，以及后续对话在不关闭会话和工作区的前提下重建新代际。
