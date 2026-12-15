# Web Shell 输入框高频消息排序与置顶

[English](./web-shell-input-history-frecency.md) | [简体中文](./web-shell-input-history-frecency.zh-CN.md)

- **状态：** 已实现（Phase 1）
- **范围：** `packages/core`、`packages/sdk-typescript`、`packages/cli`（serve 工作区输入历史存储与路由）、`packages/web-shell`

## 问题背景

当前 Web Shell 会话输入框的 Prompt 历史（daemon 侧 `<project-temp>/input_history.json` 与浏览器 `localStorage`）仅保存扁平的 `string[]` 列表，严格按最近使用时间排列（上限 `100` 条）。在实际使用中，消息复发呈显著长尾分布：少数固定指令/口令的命中率极高。现有设计带来了五个明确瓶颈：

1. **高频消息容易被一次性对话挤丢**：每次提交只把字符串移到末尾，没有记录使用次数或置顶状态。连续发出 `100` 条一次性排错消息后，每天必用的高频指令会被永久淘汰。
2. **历史搜索不利用频次，也不支持多词匹配**：`getReverseMatches()` 仅做时间倒序 + 单串 `includes`，高频常用语被埋在大量一次性消息中间；输入空格分隔的多关键词（如 `ci 评论`）也无法命中包含这些词的历史记录。
3. **历史面板针对高频复用的交互不完整**：面板键盘导航缺少 `ArrowUp`/`ArrowDown`；桌面端一刀切隐藏所有 `/` 开头的历史，连带固定参数的常用命令（如 `/review --effort high`、`/autofix-pr --watch`）也找不到；不支持置顶常用项或删除脏条目；手机端发送固定短指令必须先点填入再点发送，多出一步操作。
4. **桌面端缺少低噪音入口**：桌面端完全依赖记住 `Ctrl+R`，普通用户很难发现历史面板。
5. **跨端元数据缺失**：没有 daemon 侧的元数据持久化，手机与电脑连接同一个 `qwen serve` daemon 时无法共享使用频次与置顶状态。

## 目标

1. 为工作区 Prompt 历史引入轻量单条元数据（`count`、`lastUsedAt`、`pinned`、`pinnedAt`），并在连接同一 `qwen serve` daemon 的桌面端与移动端之间同步。
2. 保护置顶条目（`MAX_PINNED_INPUT_HISTORY_ENTRIES = 30`）永不被普通历史挤出；当非置顶历史超过 `MAX_INPUT_HISTORY_ENTRIES = 100` 时，同时保护最近窗口（`PROTECTED_RECENT_INPUT_HISTORY_ENTRIES = 30`）与高 Frecency 条目。
3. 保持输入框内 `ArrowUp`/`ArrowDown` 历史回溯为严格时间顺序（MRU），同时把历史面板升级为空查询下的 **置顶 → 常用（Frecency）→ 最近** 分区，以及有查询词时的多词分词加权检索。
4. 补齐行内一键置顶/取消置顶、行尾一键发送（保留点击整行填入编辑）、删除单条、面板 `ArrowUp`/`ArrowDown` 导航、桌面端保留带参数 `/` 命令（仅隐藏未置顶的裸 `/cmd`），以及桌面端 `+` 菜单中的低噪音历史入口。
5. 完整向后兼容旧版 v1 `string[]` 磁盘文件、不具备新能力的旧版 daemon、离线浏览器与现有 `localStorage` 键。

## 非目标

- 跨 worktree 或用户级全局历史共享（历史继续按 `workspaceCwd` 隔离）。
- 编辑器输入时的行内灰字自动补全（延后至 Phase 2）。
- 改动与 TUI 共享的 `<project-temp>/shell_history` 磁盘格式（Shell 历史磁盘格式保持 `string[]`/旧式行式不变；置顶与删除管理仅面向 Prompt 历史）。

## 设计方案

### 1. 共享数据模型、淘汰策略与排序算法（`packages/core/src/utils/input-history.ts`）

由 `@qwen-code/qwen-code-core/utils/input-history.js` 导出统一常量、类型与纯函数：

- `MAX_INPUT_HISTORY_ENTRIES = 100`（非置顶窗口上限，保持不变）
- `MAX_INPUT_HISTORY_ENTRY_CHARS = 32_768`（保持不变）
- `MAX_PINNED_INPUT_HISTORY_ENTRIES = 30`
- `PROTECTED_RECENT_INPUT_HISTORY_ENTRIES = 30`
- `FREQUENT_INPUT_HISTORY_MIN_COUNT = 2`
- `FREQUENT_INPUT_HISTORY_MAX_ITEMS = 5`
- `INPUT_HISTORY_FRECENCY_HALF_LIFE_MS = 14 * 24 * 60 * 60 * 1000`（14 天半衰期）

```ts
export interface InputHistoryItem {
  text: string;
  count: number;
  lastUsedAt: number;
  pinned?: boolean;
  pinnedAt?: number;
}

export type InputHistoryMatchSection =
  | 'pinned'
  | 'frequent'
  | 'recent'
  | 'search';

export interface RankedInputHistoryMatch {
  item: InputHistoryItem;
  section: InputHistoryMatchSection;
}
```

**Frecency 评分（`computeInputHistoryFrecency`）：**

- 当 `count >= 1` 且 `lastUsedAt > 0`：`count * 0.5 ^ (max(0, now - lastUsedAt) / INPUT_HISTORY_FRECENCY_HALF_LIFE_MS)`。
- 缺少时间戳的旧版迁移条目（`lastUsedAt === 0`）：`count * 0.25`，保证具备真实使用时间的记录排在无时间戳旧记录之前，且不伪造近期活跃度。

**淘汰策略（`pruneInputHistoryItems`）：**

- 保留每条记录原始的从旧到新下标，拆分置顶项与非置顶项。
- 置顶项上限为 `MAX_PINNED_INPUT_HISTORY_ENTRIES`（`30`），仅当超过 `30` 条时按最旧 `pinnedAt ?? lastUsedAt`（相同时按更旧下标）淘汰。
- 非置顶项超过 `MAX_INPUT_HISTORY_ENTRIES`（`100`）时：
  - 最新 `PROTECTED_RECENT_INPUT_HISTORY_ENTRIES`（`30`）条非置顶历史永久受保护；
  - 从更早的非置顶候选中按 `(frecency 升序, 原始下标 升序)` 淘汰最低分条目，直到恰好剩余 `100` 条；
  - 当所有条目均为 `count === 1` 且时间单调递增时，自动退化为精确的 FIFO 淘汰最旧条目，完全兼容现有 100 条窗口行为。
- 将保留下来的置顶项与非置顶项按原始从旧到新顺序重组返回。

**面板排序与过滤（`rankInputHistoryMatches`）：**

- **桌面端斜杠过滤（`hideBareSlash: true`）**：仅过滤不含空白字符的裸斜杠命令（`isBareSlashCommand`，例如 `/help`、`/clear`），且 `item.pinned === true` 时豁免不过滤。带参数的斜杠命令（例如 `/review --effort high`、`/theme dark`）保留在历史面板中，因为斜杠补全无法还原常用参数组合。触屏模式与 Shell 模式继续保留全部条目。
- **空查询（`query.trim() === ''`）**：
  1. `pinned`：全部置顶条目，按 `pinnedAt ?? lastUsedAt` 降序 → Frecency 降序 → 最近时间降序。
  2. `frequent`：满足 `count >= FREQUENT_INPUT_HISTORY_MIN_COUNT`（`2`）的非置顶条目，按 Frecency 降序 → 最近时间降序，最多取 `FREQUENT_INPUT_HISTORY_MAX_ITEMS`（`5`）条。
  3. `recent`：其余尚未出现在 `pinned` 或 `frequent` 的条目（去重，保证每条历史只出现一次），按严格从新到旧排序。
- **非空查询**：
  - 按空白切分为小写 token 列表，要求条目小写文本包含全部 token。
  - 匹配等级：`3`（完整规范化查询为前缀）> `2`（完整规范化查询为连续子串）> `1`（多词非连续全部命中）。
  - 同等级内按 `pinned` 优先 → Frecency 降序 → 最近时间降序。
  - 全部搜索结果归入 `section: 'search'`。

### 2. Daemon 持久化存储与 HTTP 协议

**磁盘格式（`<project-temp>/input_history.json`，仅 `prompt`）：**

- v2 JSON 对象：`{ "version": 2, "items": InputHistoryItem[] }`，沿用按文件路径串行队列与 `0o600` 原子替换。
- **读取向后兼容**：读取旧版 v1 `string[]` 文件时，按每条文本的有效重复次数恢复 `count`（未重复时为 `1`），`lastUsedAt` 为 `0`；损坏文件仍抛出错误，绝不静默覆盖。
- **写入操作**：
  - `appendWorkspaceInputHistory(workspaceCwd, 'prompt', rawEntry, now, source, recordUsage = true)`：trim 并校验长度；若条目已存在则 `count + 1`、更新 `lastUsedAt`、保留 `pinned`/`pinnedAt` 并移至最新尾（连续重复提交也递增计数）；否则追加 `{ text, count: 1, lastUsedAt: now }`；执行 `pruneInputHistoryItems` 后原子写盘。从未提交过的已有条目（`lastUsedAt === 0` 且 `count <= 1`，无论来自置顶未落盘条目、`recordUsage: false` 的草稿保全，还是旧版 v1 迁移）首次带时间戳的提交计为 `1` 而非 `2`，与浏览器客户端的计数一致；已是 `count > 1` 的未盖时间戳条目仍正常递增。新的真实发送递增不会产生这种状态：计次追加一律更新 `lastUsedAt`，草稿保全原样复制，置顶未落盘条目种子为 `count: 1`。该状态可从旧版或外部写入的数据中保留下来：写成 `{ count: 3, lastUsedAt: 0 }` 的 v2 条目，或重复同一文本的 v1 `string[]`（`normalizeInputHistoryItems` 会把重复计数累加）。该子句保留这类已累计的计数，而不是把它重置为 `1`。传 `recordUsage: false` 时条目照常落盘（或刷新位置）但 `count` 与 `lastUsedAt` 保持不变——新条目记为 `{ count: 1, lastUsedAt: 0 }`——且不记录回声令牌，因此保全未发送草稿不会抬高频次。为避免既走 `/session/:id/prompt` 又由浏览器补录 `POST /workspace/input-history` 的斜杠命令被双重计数，Prompt 写入按来源记录 5 秒内的一次性跨源回声令牌（`session` ↔ `client` 双向配对消费，不重复递增 `count`；同源连发始终正常计次）。由于配对基于时间窗而非跨接口提交 ID，若单次发送的两条腿因 daemon 繁忙或移动网络较慢相隔超过 5 秒到达，令牌会过期并导致两条腿各计一次。每次追加都会清扫**所有**工作区路径上的过期令牌，避免空闲工作区的 prompt 原文在 daemon 生命周期内被无限期驻留。
  - `setWorkspaceInputHistoryPinned(workspaceCwd, rawEntry, pinned)`：**就地**更新已有条目的 `pinned`/`pinnedAt`，不改变其位置；若置顶尚未落盘的条目，则按新旧次序插入——插到第一个 `lastUsedAt` >= 种子值 `0` 的同伴之前，即**最旧端**而不是最新尾——记为 `{ count: 1, lastUsedAt: 0, pinned: true, pinnedAt: now }`，使其首次真实提交计为 `1`，且未提交过的 prompt 不会成为 `ArrowUp` 的第一召回项。取消置顶把条目降级为普通历史，**完全不重排数组**：本来就在数组里的条目保持它被置顶前的确切位置（若重排，会把未盖戳条目从最新尾移到最旧位，使 `ArrowUp` 最后才召回它、上限裁剪最先淘汰它）。同时在这次裁剪中豁免它，使在 `100` 条普通上限处取消置顶淘汰的是 frecency 最低的**其他**条目（每条 `count` 均为 `1` 时即最旧条目，见上文裁剪规则），而不是刚取消置顶的这条；返回最新快照。
  - `deleteWorkspaceInputHistoryEntry(workspaceCwd, rawEntry)`：幂等移除匹配条目（无论是否置顶），文件不存在时不创建空文件，且保留在途的跨源回声令牌，使刚删除发送的迟到对向请求被吸收而不复活条目；返回最新快照。
- **快照与 `ETag`**：
  - `WorkspaceInputHistorySnapshot` 保留 `{ kind, entries, revision }`，并对 `kind === 'prompt'` 附带 `items?: InputHistoryItem[]`。
  - `GET` 未传 `limit` 时返回全部已存条目（最多 `100` 非置顶 + 最多 `30` 置顶）；显式传 `limit`（`1..100`）时 `entries` 与 `items` 同步截取最新 `limit` 条。
  - `prompt` 的 `revision` 对完整 `items` 计算哈希（`shell` 仍对 `entries` 计算），确保置顶、取消置顶、删除与频次递增都会刷新 `ETag`，使跨端 `If-None-Match` 立即拿到新状态而非误命 `304`。

**路由与作用域归属（`packages/cli/src/serve/routes/workspace-input-history.ts`）：**

| 路由                                          | 作用域归属         | 信任边界与失败语义                                                                                                                                               |
| --------------------------------------------- | ------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /workspace/input-history`                | `legacy-primary`   | primary runtime 存储上下文 + generation 守卫；返回 `200 { kind, entries, items?, revision }` 或 `304`。                                                          |
| `POST /workspace/input-history`               | `legacy-primary`   | `mutate()` + primary runtime 存储上下文 + generation 守卫；追加条目并返回更新后快照。                                                                            |
| `PATCH /workspace/input-history`              | `legacy-primary`   | `mutate()` + primary runtime 存储上下文 + generation 守卫；校验 `{ kind: 'prompt', entry, pinned: boolean }`（非法/不支持的 kind、entry 或 pinned 返回 `400`）。 |
| `DELETE /workspace/input-history`             | `legacy-primary`   | `mutate()` + primary runtime 存储上下文 + generation 守卫；校验 `{ kind: 'prompt', entry }`（非法/不支持的 kind 或 entry 返回 `400`）。                          |
| `GET /workspaces/:workspace/input-history`    | `selected-runtime` | `resolveWorkspaceRuntimeFromParam` + `requireTrustedWorkspaceRuntime` + generation 守卫 + `runWithWorkspaceRuntimeStorage`；绝不回落 primary。                   |
| `POST /workspaces/:workspace/input-history`   | `selected-runtime` | 同上 + `mutate()`。                                                                                                                                              |
| `PATCH /workspaces/:workspace/input-history`  | `selected-runtime` | 同上 + `mutate()`。                                                                                                                                              |
| `DELETE /workspaces/:workspace/input-history` | `selected-runtime` | 同上 + `mutate()`。                                                                                                                                              |

**能力宣告：**

- 在 `packages/sdk-typescript/src/daemon/capabilities.ts` 注册 `workspace_input_history_metadata: { since: 'v1' }`，在 `packages/cli/src/serve/capability-parity.ts` 登记 `NO_MANAGED_EQUIVALENT`，在 `packages/web-shell/client/daemon/chat-capabilities.ts` 登记 `workspace_input_history_metadata: []`。
- Web Shell 仅在当前目标同时满足信任/作用域绑定且宣告 `workspace_input_history_metadata` 时才发送 `PATCH`/`DELETE`；连接旧版 daemon 时优雅降级为纯浏览器本地元数据，不发起 `404` 请求。

### 3. Web Shell 状态管理、同步与界面

- **浏览器本地旁路元数据（`packages/web-shell/client/hooks/useInputHistory.ts`）**：
  - 保留 `${storageKey}` 为纯 `string[]`，完整兼容既有浏览器数据、测试及严格时间顺序的 `navigateUp`/`navigateDown` 回溯。
  - 在 `${storageKey}:meta` 中旁存 `Record<string, { count, lastUsedAt, pinned?, pinnedAt? }>`，随 `push`、`pushInputHistoryEntry`、`setPinned`、`remove` 与 `applyRemoteEntries` 同步维护。由于键就是 prompt 原文，这些映射使用 null 原型，确保名为 `__proto__` 的 prompt 保持为自有属性，而不会触发原型 setter 并在下次写入时被丢弃。
  - `applyRemoteEntries(..., remoteItems?)` 在收到 `remoteItems` 时合并权威服务端元数据（对仍在 pending 中的本地提交保留更高本地计数，并救回超出 100 条合并窗口的纯本地离线置顶项，同时绝不复活曾从 daemon 同步且已在远端删除的置顶项），并且在文本序列未变但元数据（`count`、`pinned`、`pinnedAt`）变化时同样返回 `true`，保证已打开的历史面板即时刷新。
  - 置顶或处理远端快照并重建元数据时，累计次数大于 `1` 的 legacy 条目保留原有计数，缺失时补齐而不是重置为 `1`；远端或旁路已有明确计数时仍以该计数为准。单次的旧版出现记录不会在本来无变化的合并中凭空新增 sidecar 元数据。这些重建不表示又发生一次真实发送，也不会让条目绕过后续的 frecency 衰减淘汰。
  - 取消置顶在本地镜像 daemon：条目保持它被置顶前的确切位置（不重排），并作为 `protectedText` 传入该次裁剪，使其在 `100` 条普通上限下不被淘汰；置顶一条不在数组中的文本时插到最旧端，与 daemon 一致。计算插入位置时会先物化完整历史（**包括仅存于元数据中的置顶同伴**），既不打乱这些同伴，也不会让新置顶的未提交文本最终回到最新尾。主 hook 的 `push` 与独立 `pushInputHistoryEntry` 都先移除 trim 后相同的旧行，再将该文本追加到最新尾，因此降级恢复的文本不会在 ArrowUp 中重复召回；使用计数仍从原始行与显式元数据推导，不从归并后的数组重新计算。若有界 `string[]` 丢失了文本但独立的置顶元数据仍存活，降级会把文本恢复为普通历史而不是将其删除。
  - 权威快照在 recency 合并后恢复置顶项的位置，而不是把它们一律追加到尾部：本地已乐观置顶的项保持本地位置；仅有远端位置的项锚定到下一个已合并远端同伴之前（或上一个之后），因此本地独有前缀与被裁掉的远端前缀都不会使其错位。因合并窗口缺失的置顶项仍单独救回，且不会把 v1 合法尾部条目当成缺失种子处理。合并后再次裁剪，使所有窗口合计都满足 30 条置顶上限及普通上限/frecency 规则。
  - `recordMetaUsage` 同样镜像 daemon 的首次发送钳制：元数据为 `{ count: 1, lastUsedAt: 0 }` 的条目（置顶种子、草稿保全、或经远端快照水化）首次真实发送计为 `1`，徽章不再先显示 `×2` 待权威快照到达后回落，离线时也不再停留在 `×2`；已带 `count > 1` 的未盖戳条目仍正常递增。v1 文本重复且缺少旁路元数据时，沿用原始出现次数，与 daemon 的归一化一致；已有旁路计数始终优先。
  - 合并在最终分类裁剪前保留下沉窗口外、frecency 仍有竞争力的高频条目与已在窗内的本地置顶，不承诺任意久远的高计数条目都能越过衰减排分。`recordUsage: false` 的草稿在快照只是回放 push 时已见 revision 时继续保持 pending。新版权威快照若已包含该文本，且用量达到本地「不递增计数」的保全元数据，则完成这次 preservation 写入而**不宣称发生了真实发送**。若远端另有 `lastUsedAt` 严格更大的真实发送，保全草稿仍留在该发送之后，不能被提升为更晚召回项，同时保留其计数与 pending 保护；普通真实发送仍要求远端 `count` 与 `lastUsedAt` 达到 pending 值。仍缺席于新版权威快照的草稿候选项按与其他 pending 条目相同的有界 miss/退役路径处理，后续远端删除不会让它们永久 pending。内容不变的 200 合并会重试此前失败的本地写入，`304` 也在不改 ETag 的前提下重试尚未落盘的 history/meta 写入。
  - 本地乐观执行 `setPinned` 与 `remove` 时递增 `mutationVersionRef`，防止在途的旧 `GET` 响应覆写刚完成的操作；远端 `PATCH`/`DELETE` 按点击顺序 FIFO 串行发出，写队列在途期间到达的 `prompt` `GET` 同步推迟到写队列排空后再执行，且 `PATCH`/`DELETE` 的瞬时网络错误经 `/health` 探测而不直接锁死会话操作；当 `PATCH`/`DELETE` 返回且期间无更新的本地变更时，用权威快照收敛并刷新 `ETag`。
- **Composer 集成（`packages/web-shell/client/hooks/useComposerCore.ts`）**：
  - 在保留 `searchMatches: string[]` 的前提下，扩展 `SearchState` 增加 `searchItems: RankedInputHistoryMatch[]`、`canManageHistory: boolean`（`!shellMode`）、`toggleHistoryPin` 与 `deleteHistoryEntry`。
  - 在 `handleSearchKeyDown` 中补充 `ArrowUp`/`ArrowDown` 循环上下选择，与现有 `Ctrl+R`、`Tab`、`Enter`、`Escape` 共存；并在非 shell 模式下补充 `Alt+P`（切换当前行置顶）与 `Alt+Delete`（删除当前行）。未按住 Shift 时，置顶快捷键在挂载和 `layoutchange` 时经 `navigator.keyboard.getLayoutMap()` 解析 `event.code`，因此 Dvorak 下 QWERTY-P 位置上报的是 `l`，不会误触发；该 API 缺失或映射表不含当前 `event.code` 时只接受 `event.key === 'p'` 或美国 Option+P 的 `('π', 'KeyP')`，不会为该物理键位上的任意字符置顶。删除行接受 `Backspace` **仅限查询为空**，因为 Apple 键盘的「delete」键上报为 `Backspace`；查询非空时，`Alt+Backspace` 有意留给搜索输入框的「向前删除一个词」手势。
- **独立历史面板组件（`packages/web-shell/client/components/composer/HistorySearchPanel.tsx`）**：
  - 从 `ChatEditor.tsx` 拆出独立组件，使 `ChatEditor.tsx` 保持在行数棘轮之下。
  - 空查询且存在置顶或常用条目时展示分区标题（**置顶**、**常用**、**最近**）；若仅有普通最近条目则不展示多余标题。
  - 当 `item.count >= 2` 时轻量展示 `×N` 命中角标。
  - DOM 结构严格保持既有不变量（`[data-web-shell-composer-history-search]` 位于面板下两层；行主 `<button>` 含标记与正文 `<span>`；行尾置顶、一键发送、删除按钮仅含 SVG 图标而不含 `<span>` 子元素，且全部使用 `onMouseDown={(e) => e.preventDefault()}` 防止触屏失焦导致布局位移）。
  - 键盘切换选中行时通过 `scrollIntoView({ block: 'nearest' })` 保持选中项在可视区域内。
- **桌面端入口（`packages/web-shell/client/components/composer/AddMenu.tsx`）**：
  - 在桌面端 `+` 菜单中增加低噪音的**输入历史**条目并提示 `Ctrl+R`（移动端已有编辑工具栏图标与 `+ → 输入历史`）。

## 约束与风险

- **文件行数棘轮**：`ChatEditor.tsx`（6100 行）与 `useComposerCore.ts`（7385 行）受 `scripts/ts-file-size-ratchet.json` 门控。通过拆分 `HistorySearchPanel.tsx` 与把排序/淘汰下沉至 `packages/core/src/utils/input-history.ts`，两文件均不超限。
- **触摸指针与布局安全**：行尾操作按钮必须阻止 `mousedown` 默认失焦行为，并使用 `margin-inline-start: auto` 锚定行尾而非 `justify-content: space-between`，避免触屏按压导致同行控件横移或点击错位。
- **多工作区隔离**：`/workspaces/:workspace/input-history` 的 `PATCH`/`DELETE` 路由必须严格校验可信工作区与未关闭 generation，绝不回落 primary runtime。
- **旧版排序边界**：旧构建把「置顶时尚未提交的 prompt」追加到最新尾，这一状态与 v1 列表中合法的最新条目无法区分，因此取消置顶不猜测、不迁移其位置。新的置顶操作会把缺失条目放到最旧端。若要刻意改变旧条目的最近使用位置，可从历史中删除它、真实重新提交该文本，再重新置顶；仅取消置顶并再次置顶不能建立新的位置。
- **多语言完整覆盖**：新增文案须同步补齐 EN、zh-CN、zh-TW（不得混入简体专用字）、ru、ar 五套词典。

## 验证计划

1. **Core 单元测试（`packages/core/src/utils/input-history.test.ts`）**：验证 Frecency 时间衰减、无时间戳旧记录权重、30 条置顶上限、最近 30 条保护 + 超 100 条 Frecency 淘汰、全 `count=1` 时退化为精确 FIFO、空查询分区与去重、多词查询分层排序，以及裸/带参数 `/` 命令过滤。
2. **Daemon 存储与路由测试（`packages/cli/src/serve/workspace-input-history.test.ts`、`routes/workspace-input-history.test.ts`、`server.test.ts`）**：验证 v1→v2 兼容读取、损坏文件拒绝覆盖、连续重复提交递增 `count`、置顶/取消置顶/删除落盘与 `ETag` 刷新、多工作区信任/generation/不回落 primary，以及能力清单断言。
3. **Web Shell 单测与 DOM 测试（`inputHistory.actions.test.ts`、`useInputHistory.test.tsx`、`useComposerCore.dom.test.tsx`、`useComposerCore.history-search.dom.test.tsx`、`useComposerCore.input-history-sync.dom.test.tsx`、`HistorySearchPanel.test.tsx`、`ChatEditor.test.tsx`、`i18n.test.ts`）**：验证乐观置顶/删除对陈旧 `GET` 的免疫、仅元数据变化触发的跨端面板刷新、`ArrowUp`/`ArrowDown` 导航、点击填入与行尾一键发送、桌面端带参数 `/` 保留以及旧版 daemon 降级。
4. **构建、类型检查、Lint 与棘轮门禁**：运行 `npm run build && npm run typecheck`、改动文件 ESLint/Prettier 检查以及 `scripts/tests/ts-file-size-ratchet.test.js`。

## 验收标准

1. 重复提交会递增 `count` 并刷新 `lastUsedAt`；高频条目在后续 `100` 条一次性输入后仍被保留，置顶条目（最多 `30` 条）永不被普通历史挤出。
2. 编辑器内 `ArrowUp`/`ArrowDown` 历史回溯保持严格时间倒序（MRU）及既有草稿/多行行为不变。
3. 空查询打开历史面板时按 **置顶 → 常用 → 最近** 分区且无重复行；多词搜索要求全部词命中，并按匹配等级、置顶、Frecency 与最近时间排序。
4. 点击历史条目主区域将其填入编辑器，点击行尾发送图标直接发送；置顶/取消置顶与删除即时生效，并在连接同一 daemon 的桌面端与移动端之间同步。
5. 历史面板支持 `ArrowUp`/`ArrowDown` 上下导航，与 `Ctrl+R`、`Tab`、`Enter`、`Escape` 协同工作。
6. 桌面端历史搜索隐藏未置顶的裸 `/cmd` 命令，同时保留带参数的 `/cmd args` 命令与已置顶的斜杠命令。
7. 多工作区 `PATCH`/`DELETE` 路由严格运行在已解析的可信 runtime 内，对未知、未信任或已关闭 generation 的工作区返回明确错误。
8. 旧版 v1 `input_history.json`、不宣告 `workspace_input_history_metadata` 的旧版 daemon 及离线浏览器均平滑降级，无报错或 `404` 请求。
