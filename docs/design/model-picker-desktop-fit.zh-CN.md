# 模型选择面板的桌面自适应

[English](model-picker-desktop-fit.md) | [简体中文](model-picker-desktop-fit.zh-CN.md)

状态：已实现并在本机验证，待评审。日期：2026-12-16。

## 问题

当前 `main` 上桌面模型选择面板仍写死为 280px，而一行里现在同时包含带提供商前缀的
模型名、32px 收藏星标、10px 滚动条，以及 `#20916` 给每个启用了推理且支持强度的
行加上的行内 effort 标签。以 Chromium 1440×900、10px 滚动条可见条件，对 26 模型
多提供商目录（25 条带提供商前缀的模型名加 1 条 60 字符日期快照）实测：

| 观测点                | 数值                                             |
| --------------------- | ------------------------------------------------ |
| 面板宽度              | 280px（写死）                                    |
| 标签列宽度            | 182px（行图标、32px 星标、10px 滚动条占去）      |
| 常规模型折行（25 条） | 25 条中 16 条（34px / 56px / 78px / 100px 混排） |
| 列表视口              | 232px，完整可见 2 行（平均约 3.3 行）            |
| 最宽带前缀示例        | `[OpenRouter] DeepSeek/deepseek-v4.1-flash`      |

此前在运行中的 `qwen serve` daemon（v0.30.2，收藏星标与行内 effort 标签合入前）
上的基线测量指向同一根因：214px 标签列里 33 行有 14 行折行（每屏约 5.3 行），而
输入框那行的模型 chip 本身保持 301×28px 单行。折行完全发生在下拉面板内。

Headless Chromium 默认隐藏滚动条，会低估问题：带 `--hide-scrollbars` 时少了 10px
滚动条占位，折行数比桌面用户实际看到的更少。

## 现状

`packages/web-shell/client/components/ChatEditor.module.css` 里三条规则叠加出该行为：

- `[data-web-shell-toolbar-popover][data-web-shell-model-picker] { width: 280px }`
  —— 写死的下限。通用 toolbar popover 本是 `width: max-content`，模型面板把它覆盖掉了。
- `.dropdownCheck .dropdownItemLabel { overflow-wrap: anywhere; white-space: normal }`
  —— 刻意选择换行而非截断，让共享长前缀的日期快照仍可区分。由
  `ChatEditor.css.test.ts` 的用例
  `wraps long model names so distinguishing suffixes remain visible` 与
  `web-shell.compact-model-labels.spec.ts` 钉住。
- `[data-web-shell-model-picker] .dropdownCheck { max-height: 232px }`。

自 `#20916` 起，每个启用推理且支持强度的行还会在 `.dropdownItemNameRow` 内、模型名
旁显示本地化的行内 effort 标签，因此一行现在必须同时容纳名称与该标签。

`data-web-shell-model-picker` 只设在锚定的 `PopoverContent` 上。手机端选择器是带
`data-web-shell-model-sheet` 的 `Drawer`，因此这两条规则都到不了它。

所以换行本身不是缺陷。缺陷是宽度被写死，而桌面窗口明明有富余空间。

## 目标

- 让桌面锚定面板按最宽行自适应，并受上限约束。
- 让锚定列表用上 Radix 报告的触发器上方可用高度。
- 超过上限的名字仍保留换行兜底，上限内的行把行内思考强度标签与名称保持在同一行。

## 非目标

- 不改 compact overlay 面板（`data-web-shell-compact-overlay`）：VS Code 伴侣
  始终用它渲染，其共享前缀行本就该换行。
- 不改手机端 sheet。
- 不改换行规则、工具栏里的模型 chip、思考强度控件与悬停卡片。
- 不做省略号，也不把提供商前缀从模型名里拆出来。

## 方案

两条规则，都限定在锚定的非 compact 面板上：

```css
:global(
  [data-web-shell-toolbar-popover][data-web-shell-model-picker]:not(
      [data-web-shell-compact-overlay]
    )
) {
  width: max-content;
  min-width: 280px;
  max-width: min(
    500px,
    var(--radix-popover-content-available-width, 500px),
    calc(100vw - 16px)
  );
}
```

```css
:global(
    [data-web-shell-toolbar-popover][data-web-shell-model-picker]:not(
        [data-web-shell-compact-overlay]
      )
  )
  .dropdownCheck {
  max-height: min(420px, var(--radix-popover-content-available-height, 420px));
}
```

`:not()` 守卫把特异性抬到写死下限那条规则之上，因此结果不由源码顺序决定，
compact 路径保住自己的 280px 下限。

两个 Radix 自定义属性都带回退值（宽度 `500px`，高度 `420px`）。在首次挂载帧里，
`onOpenAutoFocus` 会先于 Radix 写入 `--radix-popover-content-available-height` 与
`--radix-popover-content-available-width` 调用 `revealDesktopModel()`。若无回退，
`min(..., var(...))` 在计算值期失效并退化为 `none`，列表首帧失去高度约束，
`revealDesktopModel()` 会误判当前选中行已在视口内而跳过滚动定位。

## 设计决策与理由

- **用 `max-content` 而不是更大的常量。** 模型目录是用户配置，没有任何单一常量
  能同时适配两模型配置与多提供商配置。`max-content` 还会计入列表滚动条、每行的
  收藏星标按钮与行内思考强度标签，而写死下限不会。
- **`min-width: 280px`。** 短名字维持今天的宽度，面板不会缩到搜索框当初布局所依据
  的尺寸以下。
- **上限 500px。** 带行内 effort 标签时，实测 25 条带提供商前缀的行需要 498px 才能
  让名称与 effort 标签同行；500px 可容纳它，同时仍不超过 1024px 窗口的一半。没有
  该行内标签时 420px 已够用，这也是合并 `#20916` 之前的初版取 420px 的原因。
  窄窗口下仍由 Radix 可用宽度与 `100vw - 16px` 约束。
- **列表用带 `420px` 回退的 `min(420px, available-height)`。** 232px 只能显示
  2–5 行。420px 上限避免面板占满屏幕，Radix 可用高度保证它留在触发器上方，回退值
  保证首帧自动滚动到当前选中模型不失效。
- **保留换行。** 超过上限的名字仍换行，区分度最高的后缀不会丢。既有 CSS 门禁与
  compact E2E 原样通过。
- **不做省略号。** 保持 280px 并改成 `white-space: nowrap` 会截断日期快照后缀，
  例如 `[DashScope] deepseek-v4.1-flash-1214` 的 `-1214` 尾部——正是区分两个日期
  快照的那一段。
- **不做提供商前缀徽标。** daemon 的模型条目字段是
  `key/authType/modelId/name/baseUrl/envKey/...`，没有结构化的提供商显示名。
  `[Provider]` 前缀是 `name` 里的自由文本，拆它等于对用户配置做启发式解析，还会
  撞上宿主自定义行内容（`modelPicker.displayContentByModelId`）。

## 约束

- compact overlay 与手机 sheet 的渲染必须与今天逐字节一致。
- 面板不得溢出视口或 Radix 碰撞边界。
- 打开面板与悬停预览时的当前模型滚动定位必须保持完好。
- 换行规则及其 CSS 门禁保持原样。
- 上限内的行保持行内思考强度标签与名称在同一行。

## 风险

- 目录里出现极宽的行会把面板推到 500px 上限；超过上限的名字换行，这是预期兜底而
  非回归。
- `max-content` 定宽依赖滚动条被计入。测量均使用 10px 可见滚动条；隐藏滚动条的
  headless 运行会低估该问题。

## 验证计划

- `ChatEditor.css.test.ts`：三条新用例钉住宽度规则、列表高度规则（含宽度 `500px`
  与高度 `420px` 的首帧回退），以及「面板上任何 `width: max-content` 规则都带
  `:not([data-web-shell-compact-overlay])` 守卫、基础规则仍是 `width: 280px`」这
  条不变量。
- `web-shell.model-picker-fit.spec.ts`（桌面 Chromium）：开启行内思考强度标签时，
  带提供商前缀的名字单行渲染且无截断、行内 effort 标签与名称同行、面板宽度超过
  下限直到上限；超过上限的名字仍换行；列表完整可见行数多于 232px 下限能容纳的行数。
- `web-shell.model-picker-fit.mobile.spec.ts`（移动 WebKit 与 Chromium）：走 sheet、
  不存在锚定面板，每个长名字可读且无截断，60 字符名称仍换行并可滚动到。
- 既有 `web-shell.compact-model-labels.spec.ts`、
  `web-shell.model-picker-content.spec.ts`、`web-shell.composer-effort.spec.ts`、
  `web-shell.composer-hover.spec.ts`、`web-shell.model-shortcuts.spec.ts` 与
  `web-shell.model-shortcuts.mobile.spec.ts` 必须原样保持绿。
- 生产包双臂改前/改后测量：桌面 1440×900（滚动条可见）与手机 390×844（sheet）。

### 已验证结果

本机生产包双臂对照（`main` 的 `8c7e1097e5f7` vs 本分支，同一份 26 模型目录含 25 条
带前缀模型名与 1 条 60 字符超上限快照，带收藏星标与行内思考强度标签），Chromium、
10px 滚动条可见：

| 观测点                             | 改前（`main`）                  | 改后（本分支）             |
| ---------------------------------- | ------------------------------- | -------------------------- |
| 所服务 CSS 是否带守卫宽高规则      | 否                              | 是                         |
| 桌面（1440×900）面板宽度           | 280px                           | 500px                      |
| 桌面标签列宽度                     | 182px                           | 402px                      |
| 桌面常规模型折行（25 条）          | 25 条中 16 条（34/56/78/100px） | 25 条中 0 条（全 34px）    |
| 桌面 60 字符超上限快照             | 3 行标签（100px，0 截断）       | 2 行标签（78px，0 截断）   |
| 桌面列表视口 / 完整可见行数        | 232px / 2 行（均值 3.3）        | 420px / 11 行（均值 11.8） |
| 手机（390×844）抽屉尺寸 / 截断行数 | 390×717 / 0 截断                | 390×717 / 0 截断           |

- 单测：`ChatEditor.css.test.ts` 26/26；`ChatEditor.test.tsx`、
  `ChatEditor.model-hover-effort.test.tsx`、`toolbarDropdown.test.ts`、
  `ChatEditor.css.test.ts` 合计 403/403。
- E2E：`web-shell.model-picker-fit.spec.ts`、
  `web-shell.model-picker-fit.mobile.spec.ts`、
  `web-shell.compact-model-labels.spec.ts`、
  `web-shell.model-picker-content.spec.ts`、`web-shell.composer-effort.spec.ts`、
  `web-shell.composer-hover.spec.ts`、`web-shell.model-shortcuts.spec.ts` 与
  `web-shell.model-shortcuts.mobile.spec.ts` 合计 35/35（桌面 Chromium + 移动
  Pixel 7 Chromium）。
- 变异见证：还原宽度规则、还原列表高度、去掉 `:not()` 守卫都会打红
  `ChatEditor.css.test.ts`；把宽度上限改回 420px 会让桌面适配规格在行内 effort
  标签处失败；去掉高度 `, 420px` 回退会让 `web-shell.composer-hover.spec.ts` 失败。
- 最终提交上 `@qwen-code/web-shell` 生产构建、`web-shell` typecheck、ESLint 与
  Prettier 均通过。

`mobile-webkit` 在本机无法启动：WebKit 所需共享库（`libenchant-2`、
`libwoff2dec`、`libmanette-0.2`、`libhyphen`、`libGLESv2`、`libx264`、
`libwayland-client`）缺失。本机移动覆盖由 Chromium（Pixel 7）承担；CI 会跑
WebKit project。

## 验收标准

- 500px 上限内的带提供商前缀模型名连同行内思考强度标签在桌面面板中单行渲染且无横向截断。
- 桌面列表每屏可见行数多于 232px 下限，同时保持打开与悬停预览时的当前模型滚动定位。
- compact overlay 与手机 sheet 行为不变。
- 超过上限的名字仍换行，且无横向截断。

## 待决问题

无。抬高上限或做成可配置项刻意不在本次范围内。
