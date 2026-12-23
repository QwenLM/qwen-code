# 内置 Skills 构建期预解析 Manifest

[English](2026-12-22-bundled-skills-manifest.md) | [简体中文](2026-12-22-bundled-skills-manifest.zh-CN.md)

Status: 已在 PR #21717 实现（Part of #21701）

Date: 2026-12-22

## 问题

仓库在 `packages/core/src/skills/bundled/` 下内置 16 个 skills，Markdown 总计约
667 KB。此前每次内置 skills 冷发现都会扫描目录、读取每个完整 `SKILL.md`、拆分并
YAML 解析 frontmatter 并校验配置——即使本次会话从未调用任何内置 skill。列表展示所需
元数据不足正文体积的 1%。

## 目标与非目标

目标：

- 在构建/打包阶段预解析内置 skill 元数据，使运行时冷发现不再读取全部内置
  `SKILL.md` 正文，也不执行 YAML 解析。
- 完整保留所有既有语义：safe mode、覆盖优先级
  （`project > user > extension > bundled`）、动态/扩展 skills、
  `getBundledGeneratedUiSkillsDir()`、目录扫描回退、解析错误，以及目录扫描的可见性
  规则（包括 `SKILL.md` 文件缺失时的静默跳过）。
- 仅在具体 skill 被实际调用、读取或会话历史恢复引用到时，才加载其完整正文。
- 通过一致性测试锁定构建期解析与运行时解析保持一致。

非目标：

- 不改变模型目录、converter、daemon 轮询或 web-shell 行为。
- 本切片不采集整 CLI 启动验收指标（ready-to-type、首次请求、进程树 CPU 与 RSS），
  这些由 #21701 继续跟踪。
- 不向源码目录写入任何生成文件。

## Manifest 契约与构建期生成

构建会在两处复制后的运行目录旁写入 `bundled-skills-manifest.json`：

- `packages/core/dist/src/skills/bundled/bundled-skills-manifest.json`，由
  `scripts/copy_files.js` 生成
- `dist/bundled/bundled-skills-manifest.json`，由
  `scripts/copy_bundle_assets.js` 生成

Manifest 体积很小（当前内置集合约 6.6 KiB），结构为：

```json
{
  "version": 1,
  "skills": [
    {
      "dirName": "code-review",
      "relativeFilePath": "code-review/SKILL.md",
      "name": "...",
      "description": "...",
      "allowedTools": ["..."],
      "model": "...",
      "hooks": {},
      "userInvocable": true,
      "argumentHint": "...",
      "whenToUse": "...",
      "paths": ["..."],
      "priority": 10,
      "warnings": ["Skill body is empty"]
    }
  ],
  "parseErrors": [
    {
      "relativeFilePath": "broken/SKILL.md",
      "message": "Failed to parse skill file: ...",
      "code": "PARSE_ERROR"
    }
  ]
}
```

生成规则：

- 条目按目录名确定性排序且仅存相对路径；运行时按实际安装目录绑定绝对
  `filePath` 与 `skillRoot`。
- `scripts/copy_bundle_assets.js` 自包含实现与 `SkillManager.parseSkillContent`
  及 `packages/core/src/skills/skill-manager.ts` 校验一致的 frontmatter 解析器。
  由于构建脚本可能在 TypeScript 编译产物尚不存在时运行，该镜像实现有意保持局部
  实现，并由一致性测试守卫同步。
- 空正文等静态校验告警会记录在 `warnings` 中。
- 超出严格 manifest schema 的 hook 值会在生成时归一化或省略（未知 `shell` 归一为
  运行期等效的 `bash` 行为；非有限 `timeout`、非字符串元数据、非字符串 header/env
  项，以及非法 matcher/URL/command hook 会被丢弃），避免单个畸形 hook 使整份
  manifest 失效。
- 跳过临时安装残留目录（`.backup-<pid>-<timestamp>`、
  `.installing-<pid>-<timestamp>`）；遇到符号链接的 skill 目录时跟随解析
  `SKILL.md`。
- 与之前一致，`DESIGN.md` 以及已退役的 `browser-use` / `computer-use` 目录不会
  进入复制后的运行时 skills 产物。

## 运行时发现、校验与回退

`SkillManager.loadSkillsFromDir(dir, 'bundled', ...)` 会优先尝试
`tryLoadBundledSkillsFromManifest`：

1. 在读取 manifest 前先为会话级工作区发现缓存观察 manifest 路径，再读取
   `bundled-skills-manifest.json`。
2. 严格校验 manifest：版本必须为 `1`；每个条目必须具有安全的单段 `dirName`、匹配
   的 `relativeFilePath`（`<dirName>/SKILL.md`）、合法 skill 名称、非空描述、合法
   可选项（`allowedTools`、`model`、`hooks`、布尔标志、`paths`、有限 `priority`）、
   无重复 `dirName`，以及合法的错误码与路径。
3. 对每个 manifest 条目观察并 `fs.access(..., R_OK)` 其 `SKILL.md` 路径。缺失文件
   （`ENOENT`）与目录扫描一致地静默跳过；不可读文件或其他 access 错误会记录
   `FILE_ERROR` 到 `parseErrors`、通知 `onDiscoveryError` 并跳过该条目，使完整性
   标志与目录扫描保持一致。
4. 按运行时绑定路径重放 manifest 的 `parseErrors`、记录条目 `warnings`，并在不读
   正文、不做 YAML 解析的情况下物化 `SkillConfig` 对象。

当 manifest 缺失、内容损坏、版本不匹配或结构非法时，发现流程无感回退到原有目录
扫描。在开发源码模式（直接从 TypeScript 源码运行且无生成 manifest）下，始终使用
目录扫描。

安装态内容完整性权衡：manifest 发现阶段有意绝不读取 `SKILL.md` 正文，因此一个存在
且可读、但内容事后不可读或丢失 frontmatter 围栏的文件仍会按 manifest 元数据以干净的
发现标志列出，直到发生正文读取；此时同步/异步加载器会抛出类型化 `SkillError` 并记录
`parseErrors`（后续成功恢复后清除）。若内容仍保留 frontmatter 围栏，懒提取会在不做
YAML 解析的情况下返回正文，因此被改写的 frontmatter 不会重新对照 manifest 元数据
校验（重建安装前元数据仍以 manifest 为准）。目录扫描回退路径会在发现阶段解析内容并
直接剔除此类损坏文件。该权衡是保持冷发现零正文读取所必需的。

## 懒加载正文、错误语义与缓存隔离

物化后的内置 skills 通过基于 `WeakMap` 状态支持的惰性访问器暴露 `body`：

- 异步加载（`ensureSkillBodyLoaded`，供 `loadSkill` / `loadSkillForRuntime` 使用）
  读取单个 `SKILL.md`，切分 frontmatter 边界后提取去除首尾空白的正文而不做 YAML
  解析，对并发在途读取去重，并缓存具体正文字符串。
- 同步旧消费方在首次访问时触发惰性 getter 并缓存具体正文；加载成功后清除该文件先前
  记录在 `parseErrors` 中的错误。
- 读取或解析失败时，同步与异步路径均抛出类型化 `SkillError`（`FILE_ERROR` 或
  `PARSE_ERROR`）而非返回空串，并通过可变的 `state.onLoadError` 上报失败。
- `loadSkill` / `loadSkillForRuntime` 对已匹配技能向上传播该 `SkillError` 而非返回
  `null`，使 `SkillTool` 报告加载失败且绝不回退执行同名非 skill 命令；仅存在命令时
  的正常调用仍按原逻辑执行。
- `SkillManager.listSkillsAtLevel` 在为 bundled 级别加载后，为所有返回的技能绑定当前
  访问管理器的成功/错误回调，包括来自会话级工作区发现缓存的克隆。
- `cloneSkillConfig` 不复制创建者回调，确保缓存快照与克隆技能不会保留或上报到旧
  管理器。
- 若异步读取在途时正文被覆盖或被同步读取，在途结果不会覆盖已物化的正文。

## 消费方集成与一致性边界

- `SkillTool.refreshSkills` 对每个已加载技能分别处理正文读取失败（记录日志且仅失效
  该技能），避免单个损坏的内置文件清空会话内其他可用技能。
- `SkillTool.restoreLoadedSkillsFromHistory` 仅在历史首次引用某技能时惰性计算期望
  输出并跳过不可读技能，避免恢复时预读全部缓存的内置正文，也避免损坏安装态导致恢复
  失败。
- `BundledSkillLoader` 在应用 side effects（`allowedTools` allow 规则、hooks、
  workflow/tool 激活）之前先读取技能正文，读取失败时返回错误消息，避免泄漏副作用。
- 一致性测试锁定目录扫描不变量：全部内置 skills、所有可选 frontmatter 字段、hook
  子字段与 `onFailure` 取值、换行/BOM、YAML 回退解析、解析错误消息与路径、缺失文件、
  告警重放，以及缓存观察/失效。

## 兼容性、约束与风险

- 无破坏性变更：源码开发模式回退目录扫描；既有同步消费方通过惰性缓存保持兼容。
- Manifest 校验失败时 fail closed 回退到完整目录扫描，不暴露局部元数据。
- 构建期与运行时解析器必须保持同步。新增 `SKILL.md` frontmatter 字段、
  `HookEventName` 或 `HookOnFailure` 取值时，需同步更新
  `scripts/copy_bundle_assets.js`、
  `packages/core/src/skills/bundled-skills-manifest.ts` 与一致性夹具。
- 存在性/可读性校验会在 manifest 发现阶段为每个条目执行一次 `fs.access(..., R_OK)`
  与缓存观察，但绝不读取 `SKILL.md` 正文；损坏 frontmatter 的处理见上方“安装态内容
  完整性权衡”。
- #21701 的整 CLI 启动验收指标在本切片延迟，并由父 issue 跟踪，而非由本切片宣称。

## 验证计划与验收标准

- Manifest 命中冷发现仅读取 manifest（外加逐条存在性检查），0 次目录扫描、0 次
  `SKILL.md` 正文读取、0 次 YAML 解析。
- 按需加载全部 16 个内置 skills 时各文件仅读取一次、0 次 YAML 解析，并与完整目录
  扫描逐字段深度一致。
- manifest 缺失、损坏或版本不匹配时自动回退目录扫描，技能、告警与解析错误一致。
- 损坏安装态暴露类型化 `SkillError` 并写入 `parseErrors`；后续成功加载会清除已记录
  错误。
- 会话级发现缓存会在 manifest 重写（含损坏后修复为合法）时失效，围绕读取观察
  manifest 变化，并将克隆失败归属到访问者管理器。
- 双语构建/运行时一致性测试在全部内置与合成夹具上通过。

## 待决问题

- 本切片无待决问题。#21701 下的后续工作覆盖端到端冷启动验收指标与更广泛的启动优化。
