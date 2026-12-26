# Grep 回退搜索保留 Git 文件名的原始字节

[English](grep-fallback-path-bytes.md) | [简体中文](grep-fallback-path-bytes.zh-CN.md)

## 背景与范围

基线为 `2c1ab22412`。本设计处理 [#17682](https://github.com/QwenLM/qwen-code/issues/17682) 第 1 项和 [#17679](https://github.com/QwenLM/qwen-code/issues/17679) 的文件名问题。[#17530](https://github.com/QwenLM/qwen-code/pull/17530) 为回退搜索引入 Git 文件清单，[R2-6](https://github.com/QwenLM/qwen-code/pull/17530#discussion_r4601410703) 记录了非 UTF-8 路径的漏搜。第 2 项已有 [系统 rg 优先](https://github.com/QwenLM/qwen-code/pull/17698) 和 [macOS 发布签名](https://github.com/QwenLM/qwen-code/pull/19954)。第 3 项的报告已拆开测试词，基线的受跟踪文件中没有完整字面量。

用户在 Linux 仓库搜索 `needle`。默认配置先探测 PATH 中的 `rg`，再尝试内置版本。关闭 `tools.useRipgrep` 或探测失败时，`Config` 注册 `GrepTool`。`LocalExecutionEnvironment` 也直接创建该工具。本文处理 `git grep` 失败后、`git ls-files -z --cached --others --exclude-standard` 成功时的系统 grep 和 JavaScript 回退。Git 清单失败的策略、非 Git 搜索、主搜索引擎及其输出解析独立于这项改动。

## 根因与行为

`gitAwareFileList` 在分割清单前解码 UTF-8。文件名 `caf<FF>.txt` 的字节为 `636166ff2e747874`，解码后变成 `caf�.txt`。Linux 上的基线实测中，原生 `git grep` 找到原文件，强制回退后两条路径均漏搜。加入一个真正含 U+FFFD 的同名文件后，系统 grep 重复搜索后者，JavaScript 也会把它当成清单内的文件。若误读结果进入缓存，后续写入可能获得错误的读记录。

```mermaid
flowchart TD
  A["同一清单含 caf&lt;FF&gt;.txt 和 caf�.txt"] --> B["基线按 UTF-8 解码整份清单"]
  B --> C["两个条目指向 caf�.txt，原文件漏搜"]
  A --> D["预期按 NUL 分隔并验证每个路径"]
  D --> E["合法 UTF-8 走现有批处理或 glob"]
  D --> F["原始字节走文件描述符或直接读取"]
  E --> G["两份内容各命中一次，只有合法路径进入缓存"]
  F --> G
```

## 方案与约束

1. 对清单整体做 UTF-8 校验。全合法时沿用字符串快速路径。混合清单按 NUL 分隔，合法路径仍用字符串。对非法条目保留相对路径字节，按字节去重，拼接工作目录字节前缀后用 `lstat` 筛选普通文件。成功取得的清单在两个回退之间复用，避免第二次 Git 查询失败后扩大范围。首次查询失败时，JavaScript 仍按现有流程重试。保留 Git 忽略规则、工具目录排除、取消检查和 1024 项批量检查。
2. 系统 grep 按 128 KiB 批量传入普通路径。Node 的 argv 会重新编码字符串。对原始路径逐个打开文件，将描述符作为 grep 的标准输入，沿用 `-E`、`--ignore-case`、`-e`、行号和现有诊断处理。以原始路径标识匹配，忽略标准输入标签。异常诊断沿用 JavaScript 恢复流程，舍弃失败尝试的部分结果。
3. JavaScript 通过 `globStream` 遍历普通路径，使用 `allowedFiles.has` 判断是否在清单内。Linux 上多个非法名字和合法的 U+FFFD 名字可能让遍历重复产出同一字符串。仅在混合清单中按遍历返回的实际路径去重，保留大小写不同的文件。对通过过滤的原始路径直接读取，复用逐行匹配。两条路径仅在过滤时用 `decodeAnsiCBytes` 区分非法字节和 U+FFFD。JavaScript 用 `minimatch` 匹配相对路径，启用 `dot`、`nonegate`、`nocomment`，处理前导 `./`。GNU grep 对 stdin 忽略 `--include`，打开前用 `minimatch` 匹配文件名或路径后缀。系统 grep 模式禁用花括号和扩展 glob，前导 `**/` 匹配至少一层目录。复杂模式如 `src/*.txt` 跨多级目录时可能与原生 fnmatch 有差异。
4. 清单阶段逐级检查原始路径的目录。Linux 下从搜索根开始，使用 `O_DIRECTORY | O_NOFOLLOW` 打开根目录，并通过 `/proc/self/fd` 逐级相对打开子目录和文件。根目录和子目录都拒绝被换入的符号链接。每次打开下一层后释放上一级句柄。缺少 procfs 时拒绝该路径并标记搜索不完整。其他 POSIX 平台在打开前重新检查父目录，仍有并发替换时间窗。两条路径均使用 `O_NOFOLLOW | O_NONBLOCK` 只读打开并验证描述符指向普通文件，检查取消状态后再读或启动 grep，在 `finally` 关闭句柄。拒绝的原始文件不触发无范围扫描。
5. 纯文本结果以标明非 UTF-8 的十六进制路径显示命中和行号。多根搜索使用绝对路径字节。分组及去重区分字节路径和普通路径。字符串接口无法安全寻址这些文件，因此仅将正常路径放入 `resultFilePaths`、读缓存和 Code Mode 的结构化匹配。若有原始路径命中，Code Mode 标记 `truncated: true`。主引擎 `git grep` 和 `rg` 的输出仍有独立的路径解码风险。

每个原始文件最多增加一次 grep 启动，串行运行，文件描述符开销恒定。正常仓库不增加搜索进程。清单处理随路径总字节数线性增长。大量非 UTF-8 文件时进程启动成本是主要取舍。直接使用文件描述符可避免 shell 展开、额外程序依赖和子进程树取消问题。

## 验收

| 层级             | 输入与入口                                                                           | 预期                                                                                         |
| ---------------- | ------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------- |
| Linux 回归与 CLI | 真实 Git 仓库，强制 `git grep` 失败，分别启用和禁用系统 grep                         | `caf<FF>.txt` 的内容出现一次。加入合法 `caf�.txt` 后两者各一次。普通文件仍命中               |
| 回归             | 清单含忽略目录、符号链接、带前导短横线的原始文件和不同扩展名                         | `*.txt` 只命中范围内的文本，忽略目录和链接目标不出现，前导短横线按文件名处理                 |
| 回归             | 仅原始文件、无匹配、混合匹配、Code Mode                                              | 文本显示可区分的十六进制路径，普通路径可追踪，原始路径不会误记为其他文件，结构化结果标记缺失 |
| 回归             | 根目录与子目录，`*.txt`、`**/*.txt`、`./*.txt` 和 U+FFFD 字面量                      | 匹配各引擎的常见过滤规则，合法名字与原始路径不混淆                                           |
| 单元与集成       | 普通批次期间将根目录或子目录替换为链接、打开期间取消、系统 grep 报错、大批量正常文件 | 不读取链接目标，关闭描述符，保留已取得的清单，保持批次合并和普通仓库进程数量                 |
