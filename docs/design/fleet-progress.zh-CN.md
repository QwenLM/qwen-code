# 子会话任务活动

[English](fleet-progress.md) | [简体中文](fleet-progress.zh-CN.md)

## 问题与范围

环境面板将所有等待输入都写成等待回答，跟踪状态也只存在于属性中。用户应无需打开子会话就能看到最近有据可查的事件和等待原因。不新增入口、确认操作（#22958）、批量发送、轮询、模型调用或 managed-host 依赖。周边列表与入口模型见父级[子会话环境信息面板](web-shell/web-shell-environment-sub-sessions.zh-CN.md)设计。

## 决策

`sub-session-fleet-model.ts` 只使用会话和工作区均匹配的本地目录摘要，跟随本地工作区的实时摘要更新，且不允许较旧的实时水位把更新的目录时间改成更早。任务与摘要中的时间均来自 daemon 时钟；不要用浏览器时钟截断，否则远端 daemon 的时钟偏差会隐藏有效证据。运行中若有限 `recencyAt` 不早于 `startTime`，显示最近一轮开始时间，否则明确标注启动时间 `startTime`。已明确结束的完成、失败或已停止任务使用有限且不早于 `startTime` 的 `endTime`。`unknown`（失联）与 `interrupted` 的子会话可能仍在运行：记录的时间只在停止跟踪或重启恢复时写入，因此标注 `startTime` 为开始时间，不能声称已结束。首回合观察者遇到超时、事件流提前结束或订阅失败时，除非前台首回合等待已确认回合结果或派发失败，否则标记为失联（`lostContact`）；跨 daemon 的 `settled` 事件透传该可选标志；真实回合错误仍保持普通失败。不把运行时长、维护写入或沉默当成进展。目录数据可能滞后，不能覆盖任务状态。

`SubSessionFleetPanel.tsx` 和现有 `ComposerTaskChips.tsx` 弹层共用 `SubSessionProgress.tsx`。保持等待状态紧凑。只在运行中且 `waitingForInput` 为真时，根据明确的授权和提问标志细分原因，两者并存则都显示。仅在运行期间展示 `trackingStatus: no-progress`。重连（`lost-contact`）由 #22958 负责，避免重复。详情在控件下方换行。不展示对话、交互载荷、目标或错误正文。

## 验收与开放问题

检查桌面与手机布局、两种跟踪状态、时间缺失或无效、远端和工作区同名冲突、结束后残留标志，以及失联/中断任务的观测时间不得显示为结束。保持停止、打开和筛选行为。验证 managed-host 构建。暂无开放问题；工具级活动需要独立证据。
