# Managed loop 路由改为机读声明

- 状态：提案
- 关联：[#17673](https://github.com/QwenLM/qwen-code/issues/17673) 第 4、6 项，
  [Managed loop skill 资产](2026-11-14-managed-loop-skill-asset.zh-CN.md)（#17272）、
  [Managed loop 定时触发 E2E](2026-11-17-managed-loop-fire-e2e.zh-CN.md)（#17506）
- English version: [2026-11-30-managed-loop-routing-declaration.md](2026-11-30-managed-loop-routing-declaration.md)

## 问题

`packages/core/src/skills/bundled/loop/managed-loop-skill.test.ts` 里有两个守卫读的是
Java **源码文本**而非它产生的行为，且两个失败方向都已实测、非假定。

**第 4 项——路由刮取依赖代码形态。** `resolveJavaRouting` 匹配
`WorkspaceToolProfiles.X.equals(profile)` 后跟 `key = "…";` 的 `if / else if` 链，
并在 TypeScript 里重新推导 Java 的「首个匹配胜出」。对 `forProfile()` 做保持行为的
重写——switch 表达式、map 查表、提前返回——都会打红 `packages/core`，尽管没有任何
workspace 收到不同的 body。刮取还住在被钉代码的兄弟包里，拥有路由的模块看不见这条约束。

**第 6 项——creator 分类读 Javadoc 散文。** `loopBearingProfiles` 按
`/loop|cron/i` 匹配每个 `WorkspaceToolProfiles` 常量上方的文档注释来判定，因为 Java
没有机读的 creator 声明。只改文档、去掉关键词就会打红套件而路由毫无变化；一个未被
路由的 loop-bearing 常量若文档缺关键词则保持全绿。文档捕获已收紧到不会吞掉 intervening
注释，但 oracle 仍是散文。

两者与已在 #18010 落地的第 1 项同一根因：**oracle 不是真正跑的那个东西。**

## 决策

把路由**一次性声明为数据**，放在拥有它的类里，所有消费者读这份声明而不是各自重新推导。

`ManagedLoopSkill` 新增不可变的 `PROFILE_KEYS`，从 workspace profile 常量映射到 sidecar key：

```java
private static final Map<String, String> PROFILE_KEYS = Map.of(
        WorkspaceToolProfiles.SHELL_V4, "union",
        WorkspaceToolProfiles.FILES_V4, "cron",
        WorkspaceToolProfiles.INTERNAL_TEAM_LEAD_V2, "cron",
        WorkspaceToolProfiles.SHELL_V3, "wakeup");
```

`forProfile()` 在其中查表，查不到返回 `null`。路由链消失，也就没有控制流可供读者重新推导。

四个消费者，一份声明：

| 消费者                                      | 断言什么                                                                                                                                                                            |
| ------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `forProfile()`（生产）                      | 按声明路由                                                                                                                                                                          |
| `ManagedLoopSkillTest`（Java）              | 对**每一个** `WorkspaceToolProfiles` 常量（反射发现），`forProfile` 返回 skill 当且仅当一份独立期望映射列了它，且 body 就是该映射选中的那份 sidecar                                 |
| `managed-loop-skill.test.ts`（文档子集）    | 每个 Javadoc 声明了 /loop creator 的常量都在声明里                                                                                                                                  |
| `managed-loop-skill.test.ts`（core parity） | 声明的 profile→key 映射等于期望映射，其 **value** 集合等于 `MANAGED_LOOP_PROFILES`（四个 profile 共用三份 sidecar），且 `ManagedLoopSkill.java` 在声明之外真实读取了 `PROFILE_KEYS` |

Java 测试把**意图路由**绑到 `forProfile()` 的运行时行为；TypeScript parity 测试把**声明**跨语言绑住，并校验 `ManagedLoopSkill.java` 在声明之外确实读取了 `PROFILE_KEYS`（`hasDeclarationRead`）。在 `ManagedLoopSkill.java` 单文件内检查标识符活性（剥离注释与字符串字面量，并与 `declaredRouting` 共用同一声明正则）而非钉死某一种调用拼写（如 `PROFILE_KEYS.get(profile)`），使仍读取 `PROFILE_KEYS` 的同文件 `forProfile()` 保行为改写保持绿（`Optional::map`、三目、`getOrDefault`、同文件 helper 抽取），同时抓住绕过 `PROFILE_KEYS` 让声明沦为死数据的内联改写。

Java 测试的期望映射**刻意是另一份独立字面量**，不从 `PROFILE_KEYS` 读回。读回会让
断言变成同义反复——`forProfile` 本就按该表路由，拿表和自己比什么都证明不了。两份
独立陈述的「意图路由」各自与不同一侧比对，才使得写错的声明会判红。

散文分类器**只保留一个方向**。`documentedLoopProfiles` 仍读 Javadoc，但断言是
**子集**——有文档即须已声明——而不是旧的相等。方向就是全部要点：相等式会在
「只改文档、去掉关键词」时误红，子集式在该改写下保持绿（即便把全部已声明 creator
的文档都改写），却仍能在「新写了文档的 creator 忘了进 `PROFILE_KEYS`」时判红。
`documentedLoopProfiles` 的非空转由合成用例见证，而不在真实文件上设 `length > 0`
下限，从而整文件改写文档不会误红，而分类器坏掉仍会打红套件。

## 不覆盖什么

- **子集自身仍有一个误红——在另一个方向。** 实测：把**非** creator 常量的文档改写成
  **加上** `/loop` 或 `cron`（「Reads files. Not a cron tool provider.」），守卫就会要求
  它被声明，于是路由毫无变化却判红。「从已声明 creator 去掉关键词」是子集修好的方向；
  「给非 creator 加上关键词」是它保留的方向。任何读散文的守卫都有这条边，如实披露而不
  声称消除。
- **文档缺关键词的 creator——按常量是否已路由区分。**
  - **未路由**常量若文档缺 `/loop` 或 `cron`：旧相等式与新单向子集都看不见（双方共有的残留）。
  - **已路由**常量（已声明在 `PROFILE_KEYS` 与期望映射里）若文档缺 `/loop` 或 `cron`：
    旧相等式会判红（在 base 实测 34/35），新单向子集**刻意放行**（35/35）——这正是
    让「改写已路由 creator 的文档」保持绿的同一放宽。
  - 「忘了声明」那一形状——按仓库风格写了含 `/loop` 或 `cron` 的文档、却没进
    `PROFILE_KEYS`——**已被子集覆盖**，故不是本设计的限度。
- **TypeScript 侧仍在读 Java 文本。** 它读的是数据声明而非控制流，这正是被点名的缺陷：
  把 `forProfile()` 改写成仍读取 `PROFILE_KEYS` 的其他控制流形态，不再能打红
  `packages/core`。把**声明本身**改写成另一种构造（`Map.ofEntries(entry(...))`、
  静态块）仍会打断读者。该面是一个文件里的一处声明，不是无界的重写家族。读者对语法之外的
  每一种形状都 fail-closed 并给出点名消息，各有已提交夹具：声明消失、重复声明、重复
  profile 键（`Map.of` 在类初始化时就会拒绝），以及覆盖 `Map.of(...)` 整段的**整体语法
  校验**——拒绝任何不满足 `WorkspaceToolProfiles.<NAME>, "<key>"` 的参数，用一条穷举校验
  取代两条部分计数启发式，一次闭合带连字符或括号的 key、字符串字面量 profile 键、别名
  拼写条目（`SOME_ALIAS, CRON_KEY`）以及空 `Map.of()`。
- **静态活性边界。** `hasDeclarationRead` 只扫描 `ManagedLoopSkill.java` 单文件（其中
  `PROFILE_KEYS` 为 `private`），与 `declaredRouting` 共用 `PROFILE_KEYS_DECLARATION`，
  在声明缺失或重复（如静态块初始化）时 fail-closed 返回 `false`。因此把查表抽到**另一个
  文件**的 helper 会打红 core parity，除非声明随查表一起迁移或同步更新读取器；此外，若有人
  在硬编码绕过旁边刻意塞入死读诱饵（`if (PROFILE_KEYS.isEmpty())`），不在静态标识符活性
  检测范围内（与 SpotBugs 的未读字段检查同界）。
- **既有的供给 key 刮取。** `managed-loop-skill.test.ts` 保留既有的 `sidecars()` 供给 key
  检查（`"(\w+)", readSidecar(`）；它读的是 `Map.of` 字面量而非控制流，且 `PROFILE_KEYS`
  选中的每一个 sidecar key 也在运行时由 `ManagedLoopSkillTest` 加载并断言。
- 不改任何 workspace 收到哪份 body。等价性是证明的、不是声称的：Java 测试穷举每个已声明
  常量，与路由链在 base 上产生的映射逐一比对。

## 验证

- Java：`ManagedLoopSkillTest` 跑穷举；错 key、少一条、列了未声明 profile 三种改动各自打红。
- TypeScript：core parity 套件保留供给 key、映射、活性与单向子集断言；声明改动、绕开
  `PROFILE_KEYS` 的内联改写、或未声明的有文档 creator 各自打红。
- 等价性：两套里的期望映射取自 base 提交源码中 `if / else if` 链的实际产出，而非凭记忆
  抄写。把 `forProfile()` 改写成仍读取 `PROFILE_KEYS` 的不同控制流
  （`Optional.ofNullable(profile).map(PROFILE_KEYS::get)`）时，两套都保持绿。
- 沿用既有风格的变异见证：施加错误改动、看对应断言变红、字节级还原。

## 涉及文件

| 文件                                                                       | 改动                                                              |
| -------------------------------------------------------------------------- | ----------------------------------------------------------------- |
| `packages/managed-agent-server/persistence/…/ManagedLoopSkill.java`        | 声明 `PROFILE_KEYS`；`forProfile` 改查表                          |
| `packages/managed-agent-server/verification/…/ManagedLoopSkillTest.java`   | 反射驱动的穷举路由测试                                            |
| `packages/core/src/skills/bundled/loop/managed-loop-skill.test.ts`         | 以整段语法校验加活性守卫读声明；散文分类器收窄为单向子集          |
| `docs/design/2026-11-30-managed-loop-routing-declaration.md` + `.zh-CN.md` | 本设计                                                            |
| `docs/design/2026-11-17-managed-loop-deferred-pins.md` + `.zh-CN.md`       | 标注已被取代的路由链/相等式段落，并在记录中关闭 #17673 第 4、6 项 |
