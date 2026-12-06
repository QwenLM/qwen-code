# 扩展源导入调用方截止时间

[English](extension-source-import-deadline.md) | [简体中文](extension-source-import-deadline.zh-CN.md)

## 问题背景

`ManagedExtensionPackageService.importSource` 的嵌入式调用方可能需要严格遵守单次请求预算（例如在持有会话操作锁期间，每个 reconciliation page 只有 10 秒预算）。当前 `importSource` 不接受调用方截止时间：

- `ManagedExtensionPackageService` 内部固定创建一个 120 秒的
  `ManagedExtensionSource.Context`，且只用于扩展源解析与读取。
- `HarnessConnector.preparePackage` 不接收截止时间，`LinkedPackagePreparation`
  的等待仅受认领超时（默认 120 秒）和 11 分钟回复上限（`TIMEOUT_MILLIS`）约束。

因此，即便一次导入在仍有剩余预算时开始，在 Harness 准备阶段也会继续等待并超出调用方预算，导致锁持有时间过长、并发副本拿锁超时。

## 目标与范围

- 允许嵌入式调用方向 `ManagedExtensionPackageService.importSource` 传入
  `Instant deadline`。
- 用该截止时间的剩余预算同时约束扩展源访问和 linked Harness 包准备等待，且不放宽现有内部上限（120 秒源访问上限、配置的认领超时、11 分钟准备上限）。
- 当调用方截止时间在准备完成前到期时，返回可重试的 `504`
  `extension_import_deadline_exceeded` 错误。
- 保留未传截止时间（或传入 `null`）调用方的现有超时行为，包括 HTTP 控制器路由与 `defaultSkillPins`。
- 保持幂等语义：已 settled 的幂等键即使传入已过期的截止时间，也仍返回已落库的回执；因截止时间到期失败的尝试可安全使用同一幂等键重试。

非目标：

- 不修改 HTTP API / OpenAPI（带截止时间的重载仅面向嵌入式 Java API）。
- 不修改 SQL schema 或持久化逻辑。
- 不实现跨尝试可续接的 Harness 准备（重试时复用同一进行中的 Harness 请求 ID）。
- 不修改直连 push 模式 `QwenHostedHarnessConnector` 的准备逻辑（生产部署走 pull-only 的 `LinkedPackagePreparation` 路径）。

## 设计方案

### 1. 服务层 API（`ManagedExtensionPackageService`）

新增重载方法：

```java
public ManagedExtensionPackages.SourceImportResult importSource(
        String tenant, String actor, String workspace,
        String key, ManagedExtensionPackages.SourceImport command,
        Instant deadline) throws IOException
```

- 现有 5 参数 `importSource` 委托给 6 参数重载并传入 `deadline = null`。
- 当 `deadline` 非空时，扩展源访问上下文的截止时间为 `min(deadline, now + 120s)`；为 `null` 时保持 `now + 120s`。
- 幂等意图登记（`prepareSourceImport`）与已 settled 回执查询（`findOperation`）保持在任何截止时间检查**之前**，确保已 settled 的幂等键始终直接返回持久化回执，不再调用扩展源或 Harness。
- 在源解析前、源解析/读取过程中（包括在调用方截止时间已过后发生的 `IOException`）以及 Harness 准备前，若调用方截止时间已到，抛出
  `ManagedAgentException(504, "extension_import_deadline_exceeded", ...)`。
- `ManagedExtensionSource.Failure`（`NOT_FOUND`、`INVALID_SOURCE`、`UNAVAILABLE`）保持原有映射，不掩盖确定性的源错误。
- 当 `deadline == null` 时，服务层继续调用 2 参数 `harness.preparePackage(metadata, source)`，保持与现有连接器及测试替身的完全兼容；当 `deadline != null` 时，调用 3 参数 `harness.preparePackage(metadata, source, deadline)`。

### 2. 连接器契约与转发

- 在 `HarnessConnector` 新增默认 3 参数方法：

  ```java
  default PreparedPackage preparePackage(
          Map<String, Object> metadata, InputStream source, Instant deadline) {
      return preparePackage(metadata, source);
  }
  ```

- 在 `SdkHarnessBoundary` 中覆写并转发（`call(() -> delegate.preparePackage(metadata, source, deadline))`）。生产 Bean 使用 `SdkHarnessBoundary` 包装 `HarnessPoolConnector`，若此处未覆写会导致截止时间被静默丢弃。
- 在 `HarnessPoolConnector` 中覆写并转发（`linkedPreparation().prepare(metadata, source, deadline)`）。
- `QwenHostedHarnessConnector` 与 `UnavailableHarnessConnector` 沿用默认实现。

### 3. Linked 包准备（`LinkedPackagePreparation`）

新增 `prepare(metadata, source, Instant callerDeadline)`，透传至 `run(..., callerDeadline)` 与 `await(tenant, requestId, callerDeadline)`。现有 2 参数的 `prepare` / `inspect` / `preview` 传入 `null`。

- **入队前检查**：在暂存（`stage`）前和 `enqueueUnaddressed` 前检查 `callerDeadline`。若已过期，直接抛出 `504 extension_import_deadline_exceeded`，不上传对象也不入队请求；若暂存期间超时，`finally` 清理已暂存的源对象且不入队。
- **数据库请求 TTL**：`enqueueUnaddressed` 保持使用 `TIMEOUT_MILLIS`（11 分钟）。直接把短调用预算作为 DB 过期时间会触发 OSS 预签名 URL 秒级截断（`Date.from(expiresAt)`）以及 DB 与应用时钟偏差竞态。改由 `await` 使用单调时钟执行截止时间，并在到期时通过 `requests.close()` 关闭请求项，与现有 `unclaimedMillis` 机制一致。
- **有界等待（`await`）**：通过 `Duration.between(Instant.now(), callerDeadline)` 计算剩余时间并钳制到 `[0, TIMEOUT_MILLIS]`（避免遥远未来的 `Instant` 导致 `Duration.toNanos()` 溢出），配合 `System.nanoTime() - start` 比较（避免 `nanoTime` 回绕）：
  - `callerCapsReply = callerNanos != null && callerNanos < timeoutNanos`
  - `replyNanos = callerCapsReply ? callerNanos : timeoutNanos`
  - `defaultClaimNanos = Math.min(unclaimedNanos, timeoutNanos)`
  - `callerCapsClaim = callerNanos != null && callerNanos < defaultClaimNanos`
  - `claimNanos = callerCapsClaim ? callerNanos : defaultClaimNanos`
  - 到期时（`elapsed >= limitNanos`）调用 `requests.close(tenant, requestId)`：
    - 若 `closed` 状态为 `ANSWERED`，直接返回该回复，避免丢弃与 close 竞态到达的成功结果。
    - 否则，若是由调用方截止时间触发（`delivered ? callerCapsReply : callerCapsClaim`），抛出 `504 extension_import_deadline_exceeded`；若是由内部认领窗口或 11 分钟上限先触发，则保持抛出 `503 package_preparation_unavailable`。
- **资源清理**：`run` 的 `finally` 清理暂存源对象；`prepare` 未返回 `PreparedPackage` 时，`finally` 清理目标归档对象。`close` 之后晚到的 poller 回复会被 `HarnessRequestStore.reply` 拒绝。

## 设计决策与权衡

- **独立错误码 `504 extension_import_deadline_exceeded` vs 复用 `503 package_preparation_unavailable`**：
  独立 `504` 错误码使嵌入式调用方能明确区分“调用方预算耗尽”与“Harness 不可用”，便于监控打点与重试策略，同时不影响公共 HTTP 协议面。
- **非续接式重试**：调用方截止时间在 Harness 准备期间到期时，当前在途请求会被关闭，重试会发起新的准备请求。这无需改动持久化结构，并适用于单个包准备时间在预算内、多个未缓存包总耗时超出单页预算的目标场景。如果单个包准备时间持续超过单页预算，集成服务需在短锁外处理（或后续单独引入可续接准备）。

## 验证计划

1. `LinkedPackagePreparationTest`：
   - poller 延迟回复且调用方截止时间更短时，在预算内返回 `504 extension_import_deadline_exceeded`，请求项被关闭导致晚到 `reply` 返回 `false`，且暂存对象全部清理。
   - 调用方截止时间已过期时立即返回 `504`，不暂存也不入队。
   - 无人认领且 `unclaimedMillis` 短于调用方截止时间时，仍返回 `503 package_preparation_unavailable`。
   - 调用方截止时间为 `null` 时，延迟回复仍按默认超时正常成功。
2. `HarnessSdkValuesTest` 与 `HarnessPoolConnectorTest`：
   - 验证 `SdkHarnessBoundary` 将 `preparePackage(metadata, source, deadline)` 及精确的 `deadline` 透传给 delegate。
   - 验证 `HarnessPoolConnector` 将 `preparePackage(metadata, source, deadline)` 透传给 `LinkedPackagePreparation`。
3. `ManagedExtensionPackageServiceTest`：
   - Harness 延迟超过短截止时间时返回 `504 extension_import_deadline_exceeded`，操作保持 `pending` 且无发布记录；使用相同幂等键重试可成功落库并返回预期回执。
   - 对已 settled 的幂等键传入已过期的截止时间，仍返回已 settled 回执，且不调用源提供方或 Harness。
   - 两个未缓存包的单次准备耗时均在页面预算内但总和超出预算：第一个成功，第二个在剩余预算内返回 `504`，在新预算下重试第二个成功落库。
   - 扩展源读取超过调用方截止时间时返回 `504 extension_import_deadline_exceeded`。
4. 在 `packages/managed-agent-server` 中运行针对性 Maven 单元测试与 Checkstyle 检查。

## 验收标准

- 嵌入式调用方可通过 `Instant` 截止时间约束 `importSource`（包含 linked Harness 准备阶段）。
- 调用方截止时间到期时在预算内终止等待、关闭 linked Harness 请求、清理暂存对象，并抛出 `ManagedAgentException(504, "extension_import_deadline_exceeded", ...)`。
- 截止时间到期后使用同一幂等键重试可成功并仅产生一条持久化发布记录；已 settled 的幂等键在传入已过期截止时间时仍返回原回执。
- 未指定截止时间的默认调用方保持原有认领窗口与 11 分钟超时语义。
