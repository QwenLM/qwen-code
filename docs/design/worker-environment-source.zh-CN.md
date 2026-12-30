# 托管 Worker 环境来源（P0）

[English](worker-environment-source.md) | [简体中文](worker-environment-source.zh-CN.md)

## 问题与范围

CLI 观察本机，托管工具却可能在别处执行。本地（含池化）与外部 Worker 都通过已鉴权的 `POST /internal/managed-runtime/v3/context` 安装上下文。封闭回执目前只含身份信息，不能用 Java 主机补值。本次止于控制面入口，不处理持久化、授权、Harness 或 UI。

## 设计

- `packages/serve/src/managed-context-worker.ts` 仅在请求带 `X-Qwen-Managed-Worker-Environment: 1` 且安装成功时扩展响应。不改已记录的回执、绑定摘要、启动、证明、错误及正文上限。旧 Worker 忽略请求头，旧调用方仍收到原响应。请求头被移除时环境未知。
- `managed-context-envelope.ts` 与 `contracts/managed-context-v1.*.json` 定义可选 `workerEnvironment`，必含 Node 的 `platform`、`arch`，可含 `osVersion`（系统类型及内核发行版本）、`shell`（仅配置的可执行文件名；私有根为 `sh`，禁用或常驻模式省略）、`executionEnvironment`（Worker 模式，不推断虚拟化方式）。只取执行进程及已知启动模式。不开 Shell，不传环境变量表、路径、凭据、主机名、用户信息或能力，未知项省略。
- `packages/managed-agent-server` 中 `HttpRuntimeTransport.installContext` 请求扩展。`ManagedContextProtocol` 精确检查原回执并校验封闭、有界的扩展，拒绝畸形数据且不回显值。不放宽通用校验。两种提供方均经原有映射到达 `WorkspaceRuntimeTransport.installAndActivate` 的 `installed.get("workerEnvironment")`。

## 验证与交接

通过真实 Worker 处理器比较协商和旧版 HTTP 响应，覆盖重放及拒绝。共享夹具同时验证 schema 与 Java 读取，测试缺失、畸形和身份不匹配回执。验收要求取值来自 Worker，无额外字段且旧身份校验不变。重启和激活的联合跟踪留给消费者：仅在激活和所有权检查成功后使用，限定当前会话和运行时实例代次。Worker 信息仅作描述，不能证明权限。不走上下文安装的独立模式不在本次范围内。
