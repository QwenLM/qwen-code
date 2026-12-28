# 个人 Worker 工作区创建弹窗改进

[English](2026-12-28-worker-workspace-creation-dialog.md) | [简体中文](2026-12-28-worker-workspace-creation-dialog.zh-CN.md)

## 状态

已在 macOS 上实现并验证（单元测试、无头 Chromium 组件验证，以及包含 Docker MySQL 8.4 和 CLI Worker 的隔离 Local Managed Agent 真实环境）。

## 问题与现状

Web Shell 中在 Personal Worker 上创建工作区有两套表单：新建任务页的内嵌表单和独立的 Worker 绑定弹窗。两者此前都把执行位置卡片、节点卡片、允许根目录、路径输入和隔离按钮平铺展示，没有说明它们之间的关系。在一次真实 Local Managed Agent 实测中观察到：

1. 本机与远程卡片、多个节点卡片的选中态接近，执行位置区域过高。
2. 允许根目录与远端目录输入框分处两个区块，缺少作用范围说明。
3. 隔离选项没有解释 Shell 能力与审批要求。
4. 手动探测失败后仍显示肯定的创建预览，创建按钮仍可点击，尽管服务端会拒绝创建。
5. 在 390×650 视口下，聚焦的工作区名称输入框下沿被滚动区裁切。
6. 选中个人 Worker 工作区会触发 `POST /workspaces/files/query` 并返回 409 `workspace_files_unsupported`，因为个人 Worker 存储是 `EXTERNAL`，而文件引用只支持 `LOCAL` 和 `SSH_LOCAL`。

## 目标

- 让内嵌表单和独立绑定弹窗的单选状态与层级关系一目了然。
- 把路径输入与根目录快捷操作归为一组，明确作用范围关系。
- 按服务端和 Worker 实际提供的能力解释隔离级别。
- 保证创建预览与可提交状态一致，并消除可预知的 409 文件引用探测。

## 非目标与约束

- 不修改后端 API、网关允许根目录策略、探测接口或工作区创建语义。服务端在物化前仍会重新探测。
- 不承诺会话隔离一定可用前台 Shell：Shell 需要 Worker 支持、服务端开启，并逐条审批命令。
- 保留 `LOCAL` 工作区的文件引用能力，以及对未声明 `filesSupported` 的工作区使用挂载探测兜底。

## 设计决策

1. **执行位置与节点选择**：在执行位置选中卡片上显示勾选图标，在选中节点卡片上显示实心单选标记。两个执行位置卡片使用可换行的 flex 基准宽度，宽屏左右并排、窄屏上下排列，不截断标题。
2. **目录分组**：将路径输入与探测按钮放在一起，根目录快捷按钮放在下方作为范围提示和快捷填入。目录树使用相对路径面包屑（如 `Work / child`，完整路径放在 `title`）。当 Worker 只有一个允许根目录且面包屑根节点可导航返回时，省略冗余的根目录快捷行；手动输入根目录之外的路径或为多根目录时保留该行。
3. **隔离说明**：根据当前选择的隔离级别显示实时说明，并通过 `aria-describedby` 关联。会话隔离说明文件支持以及前台 Shell 的条件与审批要求；工作区隔离说明仅支持文件。
4. **预览与可提交状态**：把手动探测错误从目录浏览器提升到创建表单共享。手动或提交时探测失败会设置共同的探测错误，隐藏创建摘要、禁用提交并拦截表单提交，直到修改路径或重新探测成功。独立绑定弹窗对自己的探测结果应用同一规则：探测失败时隐藏摘要、禁用创建按钮，并在提交处理器中拒绝提交。本地化原因覆盖真实 Worker 错误码 `outside_allowed_roots`、`not_found`、`path_not_found`、`not_a_directory`、`invalid_path`、`path_unreadable`、`directory_unreadable`、`no_allowed_roots_configured`、`path_unsupported`、`local_policy_denied` 和 `path_too_long`。带已保存待办工作区的重试保留原冻结请求和确认提示。
5. **滚动与焦点**：两套弹窗都把可滚动表单主体与固定底部操作栏分离。仅在非重试的合法远程选择下，在底部上方显示限高摘要。名称输入框聚焦时自动滚动到可见区域，保证短视口完整显示。
6. **文件引用**：`useManagedFileReferences` 接收 `filesSupported`，为 `false` 时跳过探测且不返回操作。会话页已传入 `workspace.filesSupported`；创建页对个人 Worker 工作区（`pw_` 前缀，固定为 `EXTERNAL` 存储）传 `false`，其他工作区传 `undefined` 以保留未知部署的挂载探测兜底。

## 风险

- 共享 hook 参数变化影响会话页行为；通过单测同时覆盖 `filesSupported: false` 跳过和未传字段时正常探测。
- 提升探测错误状态改变了探测错误横幅的渲染位置；已更新相关单测，覆盖手动探测、改路径恢复和提交时探测被拒。

## 验证与验收标准

- 给定手动探测返回 `allowed: false`，用户查看弹窗时显示本地化错误、不显示摘要、创建按钮禁用，直到修改路径或探测成功。
- 给定单个允许根目录且支持目录浏览，弹窗打开时用面包屑替代冗余快捷行，且目录导航正常。
- 给定 390×650 视口，名称框聚焦后下沿位于滚动区内，裁切量为 0。
- 给定开启 `inputAttachments` 的个人 Worker 工作区，无论是在创建页选中还是会话元数据返回 `filesSupported: false`，都不发送 `/workspaces/files/query` 请求；当 `filesSupported` 未传或为 `true` 时仍正常探测。
- 隔离真实环境验证：创建个人 Worker 工作区，在其上创建并打开会话，观察不到任何 `/workspaces/files/query` 409。
