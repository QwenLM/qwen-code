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

三个消费者，一份声明：

| 消费者                                      | 断言什么                                                                                                                              |
| ------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| `forProfile()`（生产）                      | 按声明路由                                                                                                                            |
| `ManagedLoopSkillTest`（Java）              | 对**每一个** `WorkspaceToolProfiles` 常量（反射发现），`forProfile` 返回 skill 当且仅当声明列了它，且 body 就是声明选中的那份 sidecar |
| `managed-loop-skill.test.ts`（文档子集）    | 每个 Javadoc 声明了 /loop creator 的常量都在声明里                                                                                    |
| `managed-loop-skill.test.ts`（core parity） | 声明的 profile→key 映射等于期望映射，其 **value** 集合等于 `MANAGED_LOOP_PROFILES`（key 是四个 profile，共用三份 sidecar）            |

Java 测试把声明绑到行为；TypeScript 测试把它跨语言绑住。两者都无法单独漂移。

Java 测试的期望映射**刻意是另一份独立字面量**，不从 `PROFILE_KEYS` 读回。读回会让
断言变成同义反复——`forProfile` 本就按该表路由，拿表和自己比什么都证明不了。两份
独立陈述的「意图路由」各自与不同一侧比对，才使得写错的声明会判红。

散文分类器**只保留一个方向**。`documentedLoopProfiles` 仍读 Javadoc，但断言是
**子集**——有文档即须已声明——而不是旧的相等。方向就是全部要点：相等式会在
「只改文档、去掉关键词」时误红，子集式在该改写下保持绿，却仍能在「新写了文档的
creator 忘了进 `PROFILE_KEYS`」时判红。整个删掉分类器恰好让渡了这个抓取能力，
一轮评审已对着 base 提交实测确认；子集式把它保住，且不带那个误红。

## 不覆盖什么

- **子集自身仍有一个误红——在另一个方向。** 实测：把**非** creator 常量的文档改写成
  **加上** `/loop` 或 `cron`（「Reads files. Not a cron tool provider.」），守卫就会要求
  它被声明，于是路由毫无变化却判红。「从已声明 creator 去掉关键词」是子集修好的方向；
  「给非 creator 加上关键词」是它保留的方向。任何读散文的守卫都有这条边，如实披露而不
  声称消除。
- **文档缺关键词的 creator 仍不可见。** 子集守卫读 Javadoc，故一个新增的 loop-bearing
  常量若文档里没有 `/loop` 或 `cron`，就不会被分类，保持全绿。这是旧相等式同样存在的
  残留。而「忘了声明」那一形状——按仓库风格写了文档、却没进 `PROFILE_KEYS`——**已被
  子集覆盖**，故不是本设计的限度；本记录早先的版本声称它不可避免，一轮评审用实测反驳了。
- **TypeScript 侧仍在读 Java 文本。** 它读的是数据声明而非控制流，这正是被点名的缺陷：
  重写 `forProfile` 不再能打红 `packages/core`。把**声明本身**改写成另一种构造
  （`Map.ofEntries(entry(...))`、静态块）仍会打断读者。该面是一个文件里的一处声明，
  不是无界的重写家族。读者对**四种**形状 fail-closed 并给出点名消息，各有已提交夹具：
  声明消失；同一 profile 声明两次（`Map.of` 在类初始化时就会拒绝）；已解析条目少于
  被点名的 profile 数（例如带连字符或括号的 key）；以及 key 字面量数**超过**已解析
  条目数——用 profile **字符串**而非键常量写的条目会多出两个字面量却不产生已解析对，
  且它不点名任何常量，故点名计数与 Java 反射穷举都看不见。两个计数检查**不冗余**：第三条抓「点名了常量但 key 读不出」，第四条
  抓「根本不点名常量」。两条都是对抗审计实测到读者静默返回更小映射之后补上的。
- 不改任何 workspace 收到哪份 body。等价性是证明的、不是声称的：Java 测试穷举每个已声明
  常量，与路由链在 base 上产生的映射逐一比对。

## 验证

- Java：`ManagedLoopSkillTest` 跑穷举；错 key、少一条、列了未声明 profile 三种改动各自打红。
- TypeScript：core parity 套件保留供给 key 与映射断言；声明一改即红。
- 等价性：两套里的期望映射取自 base 提交源码中 `if / else if` 链的实际产出，而非凭记忆抄写。
- 沿用既有风格的变异见证：施加错误改动、看对应断言变红、字节级还原。

## 涉及文件

| 文件                                                                       | 改动                                           |
| -------------------------------------------------------------------------- | ---------------------------------------------- |
| `packages/managed-agent-server/persistence/…/ManagedLoopSkill.java`        | 声明 `PROFILE_KEYS`；`forProfile` 改查表       |
| `packages/managed-agent-server/verification/…/ManagedLoopSkillTest.java`   | 反射驱动的穷举路由测试                         |
| `packages/core/src/skills/bundled/loop/managed-loop-skill.test.ts`         | 读声明；散文分类器改为单向子集，其捕获夹具保留 |
| `docs/design/2026-11-30-managed-loop-routing-declaration.md` + `.zh-CN.md` | 本设计                                         |
