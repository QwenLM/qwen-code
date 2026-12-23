# Web Shell 固定导航栏的单个常驻操作

[English](web-shell-rail-footer.md) | [简体中文](web-shell-rail-footer.zh-CN.md)

## 提案

[Issue #22032](https://github.com/QwenLM/qwen-code/issues/22032) 提议增加 `sidebar.footer.renderRail?: () => ReactNode`。在现有双栏模式中，Home 承载 `render`，More 收纳 `customItems`。环境选择器需要管理自己的弹层锚点和键盘焦点。给结构化条目增加位置参数仍会让外壳控制触发按钮。

## 渲染和布局

在 WebShellSidebar.tsx 声明可选回调，将一次求值的结果传给当前选中的 Navigation 组件。Home 渲染保持独立。在 SidebarRail.tsx 中，将操作置于 Home 和 More 外、Collapse 紧前的固定 React 位置。插槽内的按钮不触发外壳的指针或键盘导航提示，以免遮挡宿主弹层。手机改由 SidebarNavigationSheet 承载。单栏先选 `render ?? renderRail` 再调用并传入 primaryExtra。已提供的 render 返回 null 时不回退。禁止搬移 DOM、监听 DOM 变动或挂载隐藏副本。

用同一个内容存在条件控制 railBaseFooterSlots 和 railFooterVisible。null 不生成容器或间距。宿主最多提供一个有无障碍名称的 40px 控件。底栏已有其他控件时，新增控件还需 6px 间距。只有宿主控件时，底栏沿用 16px 分区间距。保留首次溢出时对 More 的额外预留。范围不含任意高度测量或溢出项语义调整。

## 验收

更新 Web Shell README，验证预览开关前后节点、位置、焦点和按下状态稳定，覆盖恰好容纳的边界、唯一操作、手机触控、单栏优先级和旧行为。对比浅色和深色的真实桌面截图，并检查手机导航面板。
