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
| `managed-loop-skill.test.ts`（core parity） | 声明的 profile→key 映射等于期望映射，其 **value** 集合等于 `MANAGED_LOOP_PROFILES`（key 是四个 profile，共用三份 sidecar）            |

Java 测试把声明绑到行为；TypeScript 测试把它跨语言绑住。两者都无法单独漂移。

`loopBearingProfiles` 及其合成见证**删除**：creator 集合现在就是声明的 key 集合，
再按文档注释分类常量，等于为一个已经机读的事实提供第二个更弱的 oracle。

## 不覆盖什么

- **让渡的覆盖：有文档但未声明的 creator。** 被删的散文 oracle **确实**能抓住最现实的
  形状——新增一个按仓库风格写 Javadoc 的常量却忘了路由——因为它把该常量判为 loop-bearing
  并要求它被路由。当前四个 creator 全都这样写文档。改用声明后，这样的常量不在
  `PROFILE_KEYS` 里，Java 测试的期望映射也没有它，两套都保持全绿。这是**本改动接受的
  回归**，不是散文 oracle 同样存在的限度：它被实测出的假绿是更窄的「文档缺关键词」那种。
  剩下的是 Java 穷举加期望映射，能抓错条目与少条目，抓不到「整条忘了声明」。任何机读的
  creator 集合都有同样的「忘了声明」缺口；散文 oracle 的覆盖面来自文档被自然地写出来，
  代价则是每次改写文档都误红。
- **TypeScript 侧仍在读 Java 文本。** 它读的是数据声明而非控制流，这正是被点名的缺陷：
  重写 `forProfile` 不再能打红 `packages/core`。把**声明本身**改写成另一种构造
  （`Map.ofEntries(entry(...))`、静态块）仍会打断读者。该面是一个文件里的一处声明，
  不是无界的重写家族。读者对三种形状 fail-closed 并给出点名消息，各有已提交夹具：
  声明消失、同一 profile 声明两次（`Map.of` 在类初始化时就会拒绝）、以及某条目
  点名了 profile 但配对模式读不出来（例如带连字符或括号的 key）。最后一条检查是
  对抗审计实测到「读者对这些 key 静默返回更小映射」之后补上的。
- 不改任何 workspace 收到哪份 body。等价性是证明的、不是声称的：Java 测试穷举每个已声明
  常量，与路由链在 base 上产生的映射逐一比对。

## 验证

- Java：`ManagedLoopSkillTest` 跑穷举；错 key、少一条、列了未声明 profile 三种改动各自打红。
- TypeScript：core parity 套件保留供给 key 与映射断言；声明一改即红。
- 等价性：两套里的期望映射取自 base 提交源码中 `if / else if` 链的实际产出，而非凭记忆抄写。
- 沿用既有风格的变异见证：施加错误改动、看对应断言变红、字节级还原。

## 涉及文件

| 文件                                                                       | 改动                                     |
| -------------------------------------------------------------------------- | ---------------------------------------- |
| `packages/managed-agent-server/persistence/…/ManagedLoopSkill.java`        | 声明 `PROFILE_KEYS`；`forProfile` 改查表 |
| `packages/managed-agent-server/verification/…/ManagedLoopSkillTest.java`   | 反射驱动的穷举路由测试                   |
| `packages/core/src/skills/bundled/loop/managed-loop-skill.test.ts`         | 读声明；删除散文分类器及其见证           |
| `docs/design/2026-11-30-managed-loop-routing-declaration.md` + `.zh-CN.md` | 本设计                                   |
