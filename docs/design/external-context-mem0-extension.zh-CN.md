# 管理员配置的 Mem0 外部上下文扩展

[English](external-context-mem0-extension.md) | [简体中文](external-context-mem0-extension.zh-CN.md)

**状态**　基础集成和可选的自动召回功能已实现。管理员从源码构建这个私有工作区。

**日期**　2026-08-28

**相关规范**　[外部上下文提供方扩展](./external-context-provider-extensions.md)

**相关实现提案**　[PR #9952](https://github.com/QwenLM/qwen-code/pull/9952)

## 设计决策

兼容 Mem0 的服务通过名为 `external-context-mem0` 的自包含本地 stdio 扩展接入。扩展实现 External Context MCP Profile v1，依据管理员维护的版本化方言文件，将固定的 `context_search({ query })` 调用转换为上游请求。

管理员负责选择和维护服务配置。实例文件绑定一个端点、作用域、凭证环境变量名、超时时间和方言文件的绝对路径。方言文件采用封闭的 `DialectV1` 语法描述请求和响应的差异。管理员用 `id` 作为审计标签，它与注册表和文件名无关。

按需检索以 External Context MCP Profile v1 为互操作边界。可选的自动模式沿用 Qwen 现有的 `UserPromptSubmit` Hook 契约。所有服务差异都在扩展内处理，无需在 Qwen Core 增加服务注册表、公开的提供方 SDK、动态模块加载机制，也无需扩展私有的 `ProviderConfig` 联合类型。已有的直接集成继续提供兼容支持。

默认扩展清单仅声明 MCP。管理员可以单独安装随扩展提供的 `UserPromptSubmit` 命令 Hook，在提交提示词前检索上下文。安装扩展后需要显式启用此模式。详见[管理员配置的 Mem0 可选自动召回](./external-context-mem0-auto-recall.md)。

## 目标

- 管理员可以自行接入兼容只读检索的服务，无需等待 Qwen 发版或依赖内置的提供方数据。
- 模型始终使用 `context_search({ query })`。管理员控制端点、凭证、作用域、超时和方言。
- 沿用扩展已实现的请求限制、响应规范化和失败处理机制。
- 默认安装仅支持按需检索，管理员可通过专用 Hook 配置显式启用自动检索。
- 超出封闭语法范围的协议可以通过独立的本地或远程 MCP 扩展接入。

## 非目标

以下内容超出本设计的范围。

- 发布提供方预设、特定服务的契约测试数据或真实服务凭证。
- 在常规 Qwen 设置或扩展设置中增加配置路径选项。
- 支持任意请求模板、JSONPath、脚本或自定义请求头。
- 探测上游协议版本或在版本间回退。
- 默认启用自动召回，或在同一安装配置中同时启用按需 MCP 和自动 Hook。
- 在检索协议中加入记忆创建、更新、删除、重定向或重试。
- 迁移或移除已有的外部上下文直接集成。

## 架构

```mermaid
flowchart LR
    Q["Qwen Core"] --> P["External Context MCP Profile v1"]
    P --> E["external-context-mem0 stdio Extension"]
    I["Administrator-owned InstanceConfigV2"] --> E
    D["Administrator-owned DialectV1"] --> E
    E --> R["Bounded request engine"]
    R --> S["Compatible HTTP service"]
    H["Optional administrator-owned UserPromptSubmit Hook"] --> R
    A["Administrator-owned InstanceConfigV3"] --> H
```

本地扩展负责加载配置和转换 HTTP 请求。按需检索通过 MCP 规范调用它，可选的自动模式通过现有命令 Hook 契约访问请求引擎。对于超出方言语法范围的服务，由服务方独立实现 MCP，保持方言语法和 Qwen Core 的边界清晰。

## 版本模型

四类版本各自独立。

1. **MCP 规范版本**定义 Qwen 与扩展间的工具契约。本扩展实现 External Context MCP Profile v1。
2. **实例结构版本**定义管理员提供的绑定。MCP 运行时使用 `schemaVersion: 2`，独立的自动召回 Hook 使用 `schemaVersion: 3`。每个入口都拒绝另一种入口的配置。
3. **方言版本**定义封闭请求和响应语法的解释方式。此设计沿用 `dialectVersion: 1`。
4. **上游 API 版本**由服务方管理，仅体现在管理员配置的端点和静态方言路径中。

实例结构或方言版本不兼容时，扩展拒绝启动。原有注册表从未提供可用的服务实现，因此旧版 `schemaVersion: 1` 配合 `preset` 的配置格式已移除。

## 实例配置

`InstanceConfigV2` 提供部署所需的绑定信息。

```json
{
  "schemaVersion": 2,
  "dialectPath": "/etc/qwen/external-context/memory.dialect.json",
  "endpoint": {
    "origin": "https://memory.example.com",
    "basePath": "",
    "allowInsecureHttp": false
  },
  "credentialEnv": "MEMORY_API_KEY",
  "scope": {
    "userId": "repository-memory"
  },
  "timeoutMs": 5000
}
```

扩展通过进程环境变量 `QWEN_EXTERNAL_CONTEXT_MEM0_CONFIG` 获取此文件的绝对路径。托管部署可通过系统环境、受控启动器或固定的 MCP 配置传入该变量。生产配置文件通常位于工作区之外。只有当仓库位于部署方的管理信任边界内时，才可信任仓库中的配置文件。

`dialectPath` 也必须是绝对路径。扩展仅按该路径读取文件，拒绝相对于实例文件的路径、环境变量插值和 URL，也不会搜索备用位置或监听变化。两个文件的大小上限均为 64 KiB，启动时各读取一次。重启扩展后配置变更生效。

端点将 `origin` 和 `basePath` 分开，便于独立验证主机信息和拼接路径。管理员固定作用域值。方言中每个位置只要取值非 `omit`，实例就必须提供对应的值。位置为 `omit` 时，提供该值会触发校验错误。管理员可在固定作用域和 `omit` 之间选择，语法中没有可选作用域。

凭证仅存放在进程环境中。`credentialEnv` 指定环境变量名称。扩展在两个文件及所有语义约束通过校验后才读取凭证。

## 方言配置

第二个文件遵循已有的 `DialectV1` 结构。以下示例使用虚构配置说明契约。

```json
{
  "dialectVersion": 1,
  "id": "organization-memory-v1",
  "auth": "authorization-token",
  "search": {
    "method": "POST",
    "path": "/memories/search",
    "queryLocation": "json",
    "userIdLocation": "json.filters",
    "agentIdLocation": "omit",
    "appIdLocation": "omit",
    "limitField": "limit"
  },
  "response": {
    "collection": "results",
    "idField": "id",
    "contentField": "memory",
    "titleField": "omit",
    "uriField": "omit",
    "scoreField": "score",
    "updatedAtField": "omit"
  }
}
```

方言语法仅支持以下选项。

- 认证方式为 `authorization-token`、`authorization-bearer` 或 `x-api-key`。
- 搜索请求使用 `GET` 或 `POST`，路径固定且精确匹配。
- 查询、用户、智能体和应用字段的位置按各字段允许的枚举值选择，取值范围为 `json`、`json.filters`、`query` 或 `omit`。
- 结果数量字段为 `top_k`、`limit` 或 `omit`。
- 响应集合为 `results` 或根数组。
- 响应字段仅可选用结构中明确列出的简单字段名。
- `threshold` 和 `rerank` 是具有固定类型的字段。

方言禁止任意请求头、请求体插值、JSONPath、代码、环境变量展开、重定向、响应变换和触发器行为。管理员决定 `id` 的命名和版本策略，它可以独立于文件名和实例文件中的值。

## 启动与失败行为

扩展依次执行以下步骤。

1. 从进程环境读取 `QWEN_EXTERNAL_CONTEXT_MEM0_CONFIG`。
2. 在大小限制内读取并解析 `InstanceConfigV2`。
3. 验证 `dialectPath` 为绝对路径，在大小限制内读取并解析 `DialectV1`。
4. 校验端点、HTTP 显式授权、静态路径、GET 与 JSON 的兼容性以及作用域一致性。
5. 读取 `credentialEnv` 指定的凭证。
6. 使用现有的受限请求引擎启动 stdio MCP 服务器。

任一步失败时，进程都不暴露工具。错误按固定类别报告，涵盖实例配置不可用或无效、方言路径非绝对路径、方言配置不可用或无效，以及端点、路径、作用域或方言语义无效。错误消息排除实际路径、端点、查询、凭证和上游响应。

## 安全与请求边界

- 模型只能提供 `query`。端点、凭证、作用域、方言、超时和结果数量上限均由管理员决定。
- 默认要求 HTTPS。受信任的私有网络可通过 `allowInsecureHttp` 显式允许明文 HTTP。
- `origin` 校验拒绝内嵌凭证、查询字符串、片段和路径。静态路径校验拒绝路径穿越、百分号编码、控制字符和歧义分隔符。
- 请求引擎禁用重定向、重试、协议版本探测和响应缓存。
- 请求设有超时上限。响应在解析 JSON 前限制为 1 MiB，按固定字段规范化，最多返回五条结果。
- 检索内容按不可信外部上下文处理。固定作用域仅用于路由，授权由服务端负责。
- 本地扩展使用 Qwen 进程所属用户的权限运行。扩展包仅用于分发，不提供沙箱或权限隔离。

## 只读检索边界

默认清单只暴露 `context_search`，不包含 Hook。方言不能启用记忆创建、更新、删除或自动召回。管理员可选安装的 Hook 只改变受限检索的执行时机。写入协议涉及幂等性、重复提交、超时和授权等不同语义，需要通过独立配置或扩展实现。

## 打包与服务归属

CLI 提供[内置 Mem0 支持](./bundled-mem0.zh-CN.md)。独立的 `@qwen-code/external-context-mem0` 工作区标为私有。包和扩展清单的版本号跟随 Qwen Code 的发布版本。发布流程在 npm 发布、版本冲突检查和续发时的渠道检查中都会跳过该工作区。

需要自定义方言的管理员可以[从固定版本的源码构建扩展](../../integrations/external-context-mem0/README.md#installation)。工作区包含打包后的入口、配置结构、扩展清单、通用示例和文档。管理员提供实例文件、方言和凭证。打包内容排除提供方预设、标识符以及特定服务的契约测试数据。

服务符合 `DialectV1` 时，管理员编写并验证本地方言文件。服务超出其范围时，服务方独立发布实现 External Context MCP Profile v1 的 MCP 扩展。两种情况都由服务方负责接入，无需 Qwen 发布内置提供方。

## 推进计划

1. **PR0** 记录扩展架构和外部上下文规范的边界。
2. **PR1** 加入自包含检索运行时、标准配置结构、受限请求引擎和合成契约测试，注册表初始为空。
3. **PR2** 用管理员维护的 `InstanceConfigV2` 和 `DialectV1` 文件替换未使用的注册表，沿用请求引擎和规范边界。
4. **分发跟进** 将内置 Mem0 随 CLI 分发，管理员配置的扩展通过私有工作区提供源码构建。
5. **自动召回跟进** 加入由管理员独立安装和管理的 Hook 配置，默认清单仅声明 MCP。
6. 单独设计可移植的写入能力。

管理员维护兼容的方言数据，协议不兼容的服务使用各自的 MCP 扩展。计划中没有由 Qwen 维护提供方预设的 PR3。

## 验证

验证覆盖全部标准配置结构、64 KiB 文件大小限制、无法读取或格式错误的配置、不支持的配置、相对路径和语义无效的配置、凭证读取顺序、合成 GET 和 POST 请求契约、响应规范化、MCP 工具范围、Hook 来源、仓库范围限制、内容清洗、失败时放行和总耗时限制。验证还包括连接本地模拟 HTTP 服务启动实际的 stdio MCP 和 Hook、重新加载行为、打包内容、构建、类型检查、lint 和测试。验证仅使用本地模拟服务。
