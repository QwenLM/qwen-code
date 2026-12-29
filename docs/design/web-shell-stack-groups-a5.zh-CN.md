# Web Shell Stack 分组（A5）

[English](web-shell-stack-groups-a5.md) | [简体中文](web-shell-stack-groups-a5.zh-CN.md)

## 缺口与范围

会话总览已有 Stack 分组。链条表示顺序，不能说明兄弟节点之间的实际依赖。在桌面和手机列表的 Stack 组头复用已有位置弹层。不新增入口，不引入 managed-host 依赖，不调用 daemon，不轮询，不在生产中放入样例数据。

## 设计

每个已授权分组渲染一次 `packages/web-shell/client/components/overview` 下的 `OverviewStackGroup.tsx`。保留传入的 `SessionCard` 顺序，分别标注两组直接邻接关系，只在组内解析名称，不从位置推断边。只消费 A4 汇总与有序依赖边的展示字段，不读取候选绑定。使用传入的本地化标签和原因显示 `unknown`、`blocked`、`satisfied`，保留重复边。无汇总时仅显示拓扑。用会话名称标识依赖，不猜测边对应的 PR。通过共享按钮将原始卡片及准确的 PR 绑定回传宿主。组件不选择工作区、不打开 URL、不推导就绪状态。

## 验证与交接

测试菱形依赖、缺失成员、多绑定、无操作权限和空输入。在窄屏浏览器检查换行及 44px 触控目标，在桌面检查键盘操作。组头只接收筛选后的 `groupMembers`，保持展开行、选择、批量操作、分页和子会话入口不变。总览派生图前排除跨工作区歧义 ID 和评审、验证 PR 证据。复用会话导航和工作区 PR 控制台，支持外部打开回退。验证分组详情不能打开隐藏成员且 managed-host 保持隔离。A4 完成逐边输入组装前不展示任何判定。
