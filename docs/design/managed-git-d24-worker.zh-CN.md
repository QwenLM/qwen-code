# D24：精确绑定的 LOCAL Git 探测

[English](managed-git-d24-worker.md) | [简体中文](managed-git-d24-worker.zh-CN.md)

## 契约与限制

已有索引与引用引擎能预测变更，但 Worker 仅暴露 Git 读取。增加独立的 v1 `workspaceGitIndex`、`workspaceGitRefs`、`workspaceGitPlan`、`workspaceGitRefsPlan` 握手。调用者须逐项要求匹配版本；读取和检查均不代表写授权。本层不含 HTTP、监督、SSH 写入、Windows 执行、切换分支和克隆传输。

## 派发与身份

`managed-runtime-bootstrap.ts` 每次只接受一种探测载荷。拒绝重复 JSON 键及含 `inspect` 在内的混合消息。仅 `local-files` 在根身份精确匹配且可选 Session 作用域验证通过时可派发 `gitIndex`、`gitRefs` 或 `gitPlan`。转义后的 UTF-8 字节连同成功信封及 LF 不超过 2 MiB。

`managed-workspace-git.ts` 检查精确目录，不回退父仓或接受嵌套检出。派发前核验 Git 目录和完整元数据。执行后复核：读操作绑定相同元数据；写操作可能改变索引、对象、引用和配置，因此绑定稳定目录身份及工作树指针。后验失败不能证明回滚，调用方仍须隔离与对账。

Session 链接工作树仅支持引用：当前索引引擎要求 `.git` 为目录。在此拒绝索引执行和计划，不得转向主检出。普通检出的 `gitIndex` 提交使用与计划相同的 `commitTime`。`gitRefs` 及其计划不接受时间戳。

## 验收

在临时 Git 仓库中将 `gitPlan`（`phase: prepare`、变更 `input`、提交时固定 UTC 秒 `commitTime`）与执行后独立的 `actual` 对比。各引擎内比较 `head`、`symbolicRef`、`index`、`files`、`refs`、`config`。验证预演与观测不改变仓库字节、条件写入冲突及含糊或不安全探测的拒绝。在 #22796 上验证三种互斥模式。`read` 保留有界发现、完整元数据检查和原读取预算。`inspect` 保留 Session 快照、私有元数据与公共配置检查，不绑定共享对象时间戳。`exact` 必须命中选定检出。检查和精确派发各自按序列化成功响应行核算 2 MiB 上限。
