# 自定义 output style 文件

[English](2026-09-02-output-style-files.md) | [简体中文](2026-09-02-output-style-files.zh-CN.md)

承接内置样式（#9565、#10282）、`general.outputStyle` 设置与 `--output-style`
标志（#10283），以及 `/output-style` 选择器（#10683）。那些切片让
`OutputStyleSource` 带上了 `user`、`project` 和 `extension` 三个成员，却没有任何
代码去填充它们。本切片填充前两个。

## 样式文件是什么

位于 `~/.qwen/output-styles/` 或 `<project>/.qwen/output-styles/` 的一个 Markdown
文件。正文就是提示词段落；可选的 YAML frontmatter 携带 `name`、`description` 和
`keep-coding-instructions`。每个字段都有默认值（文件名、正文首行、被遮蔽内置样式
的值，或 `false`），所以一个裸 Markdown 文件就是合法样式。这些键刻意采用
kebab-case：它们正是为其他 CLI agent 编写的样式文件已经在用的键，因此同一个文件
在两边都能用。

## 决策

- **只有两个目录，且只读顶层。** 不做 policy/managed 级，不做额外目录扫描，不做
  递归。其中每一项都是各自独立的决策，各有自己的信任故事；要让功能可用，一个都
  不需要。加载器接收一个目录和一个来源标签，所以将来若真要增加层级，每级只是多
  一次调用。
- **project 文件两侧都要求工作区受信任。** checked-in 的样式文件就是提示词。CLI
  仅在 `isWorkspaceTrusted` 认可时才把 project 根传给 catalog，命令也通过
  `config.isTrustedFolder()` 做同样的判断。该门禁在样式被消费处重新检查，而不只是
  在读取处，因此会话中途撤销信任（IDE companion 会就地改变判定，无需重启）会把
  project 样式从提示词中摘掉，而不是让它在本次会话余下时间里继续嵌在里面。
- **样式文件只能读它自己。** 正文会逐字进入系统提示词，所以链接是一条外泄通道：
  project 文件根本不允许是软链，user 文件可以是（dotfiles 用法很普通），但其目标
  必须留在用户自己的某个根之内；两级都拒绝硬链接，也都对规范化路径做 confine，
  因此软链的*祖先*目录同样会被抓住。这与守护同一个汇聚点的 `readLoopTaskFile`
  一致。
- **user 级接受两个根：样式的读取位置，以及 home 目录。** 未设 `QWEN_HOME` 时主根
  本来就是 home 目录，所以 `~/.qwen/output-styles/x.md -> ~/dotfiles/x.md` 能解析。
  显式的 `QWEN_HOME` 会把主根一起迁走；若把该级只 confine 到迁移后的目录，就会丢掉
  同样这套文档认可的用法，尽管目标仍是用户自己的文件。因此 catalog 传入
  `[getUserOutputStylesRoot(), homeDirOrEmpty()]`，目标落在任一根内即接受。空根、或无法
  规范化的根，不授予任何权限，也不会中断遍历，因此拒绝诊断仍会把能规范化的那些根
  各列一次；若一个都无法规范化，则按传入原样列出配置的根，一个都没传时则输出
  `any configured root`。`homeDirOrEmpty()` 把根本读不出来的 home 目录
  （`os.homedir()` 抛错）视为缺失，因此**绝对路径** `QWEN_HOME` 下的 catalog 会
  降级到它仍能读到的样式，而不是抛错，并经与跳过文件相同的 debug 日志报告被丢弃
  的根。`resolveUserStyleLevel()` 把 user 级整体守住：`getUserOutputStylesRoot()`
  回落到 `homeDirOrEmpty()`，而仍会抛错的那几条读取——`QWEN_HOME` 未设置时的
  `Storage.getGlobalQwenDir()`、写作 `~/...` 时的 `Storage.resolvePath()`——会被接住，
  于是跳过该级而不是把异常抛出 catalog，内置样式与 project 级保持可用。波浪号写法要
  展开的正是那个读不出来的 home，所以这一路仍然没有 user 级样式可读；跳过本身经同一条
  debug 日志报告。project 级保持单根。迁移后的
  `QWEN_HOME` 应当仅由该用户可写：在共享或系统目录上，任何能写该目录的人都能指名
  调用用户 home 内的文件，而其正文会送达模型。
- **`--bare` 与 `--safe-mode` 只保留内置样式。** 这两种模式本就忽略该设置并拒绝
  `/output-style`；那里从不读 catalog，所以一个坏文件影响不到诊断运行。
- **优先级 project > user > built-in，按大小写不敏感的名字。** 与 `SkillManager`
  一致。自定义文件可以遮蔽内置名字；把文件命名为 `concise.md` 的用户得到的就是
  自己的文件，这是最不意外的结果，也与 skills 的行为一致。
- **`keep-coding-instructions` 默认取它所遮蔽的值。** 什么都不声明、又遮蔽了某个
  内置样式的文件，继承该内置样式的值，因此重写 `concise.md` 只改变措辞，而不会静默
  删掉内置样式携带的软件工程指导。没有内置对应物的文件默认 `false`：在它自己说明
  之前，假定它描述的是别的事情。它删掉的那一节恰好是软件工程工作流指导；安全规则
  与工具指导仍然保留。
- **提示词里的名字取自 definition，而不是文件名。** headless 的 `Learning` 规则
  按内置 definition 判定，所以用户自己的 `Learning.md` 不会因为名字撞车而在
  headless 运行中被丢掉。
- **Arena 同伴不盲目继承呈现风格。** 同伴是一个全新的 headless 编码 agent：它遵循
  主会话同样的提示词覆盖与 headless 规则，并且绝不会继承一个删掉了它自身工作所依赖
  的编码指导的样式。
- **使用时重读，无缓存，无 watcher。** catalog 在启动时（解析设置或标志）、选择器
  打开时，以及把名字交给 `/output-style` 时读取。两次小目录读取很便宜，而且这意味着
  新增文件无需重启。对*当前生效*样式文件的手工编辑仍需重新选择一次，因为提示词只在
  apply 时重建。
- **坏文件被跳过，而不是致命错误。** 空正文、保留或畸形名字、非文本（UTF-16 或
  二进制）文件，或超过体积上限的文件，都会记入 debug 日志，其余文件照常加载。该上限
  是注入提示词的文件文本的全仓通用上限，并且按实际读到的字节数判定，而不是按文件
  可能超出其增长的 `stat` 判定。启动流程本就对未知设置值应用「不锁死」规则。
- **不可信文本在解析边界处被净化。** 两个 description 来源都会剥掉转义序列、控制
  字符与格式字符，并且 description 有长度上限，因此每一个现有和将来的选择器界面都
  得到与 name 字段同样的处理。HTML 注释在切正文处就被丢弃，与兄弟加载器
  `.qwen/rules/` 的做法一致，所以只写给人看的备注不会被喂给模型。
- **选择器针对它展示过的那份列表做解析。** hook 保留打开时加载的 catalog，并针对
  那份列表解析选择，而不是重新读取，因此光标下的行不会被换掉。其后果是：选择器打开
  后被删除的文件，仍按打开时的快照 apply；随后持久化的那个名字会在下次启动时告警并
  回落到默认样式。当 catalog 不再携带当前生效样式时，它会被加进那份列表，因此标记
  保持真实，一次 Enter 也不会把 `default` 持久化到一个仍然生效的样式之上。

## 范围之外

- 扩展自带的样式（`source: 'extension'`），包括 Claude-plugin 转换器目前会对其告警
  的 `outputStyles` manifest 字段。下一个切片。
- 一个设置文件 watcher，在会话中途应用手工编辑的 `general.outputStyle`。
