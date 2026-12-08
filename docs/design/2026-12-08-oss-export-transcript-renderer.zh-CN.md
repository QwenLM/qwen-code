# 导出会话渲染器迁移至阿里云 OSS 内容寻址托管

[English](2026-12-08-oss-export-transcript-renderer.md) | [简体中文](2026-12-08-oss-export-transcript-renderer.zh-CN.md)

**状态：** 提案（Proposed）
**日期：** 2026-12-08

## 问题背景

导出的 HTML 会话记录通过外链加载运行时脚本（`export-transcript-document.js`，约 2.19 MB）和作用域样式表（`export-transcript-document.css`，约 1.93 MB），并启用 `sha384` SRI 校验与 `crossorigin="anonymous"`。当前这两份静态资产随 `@qwen-code/qwen-code` 主包发布到 npm，并通过 `unpkg.com` 分发：

```text
https://unpkg.com/@qwen-code/qwen-code@<version>/export-transcript-document.{js,css}
```

这一做法让下游发布流程——尤其是 `.github/workflows/release-vscode-companion.yml`——强耦合于两层外部同步延迟：

1. **npm 发布审核/处理队列（约 20–25 分钟）：** `npm publish` 返回仅代表入队，registry 真正对外可读存在显著滞后。
2. **unpkg 同步/缓存延迟（额外约 5–10 分钟）：** unpkg 滞后于 npm registry，端到端可用耗时达到约 30 分钟。

由于 `release-vscode-companion.yml` 由 `release: published` 事件立即触发，目前其 `prepare` job 只能用 40 分钟预算的循环（`--retry 80 --retry-delay 30 --retry-all-errors`）死等 `unpkg.com` 就绪，之后才开始 5 平台 VSIX 构建。一旦 npm 审核偶尔超过 40 分钟，VSCode 插件发布就会直接失败；即便成功，每次发版也要白白空等约 30 分钟。

把渲染器重新内联回导出 HTML 并不可行：两者合计约 4.1 MB，会让每一个导出的会话文件都膨胀 4 MB 以上（这正是 `#9812` 当初将其外置的原因）。

## 现状

- **构建与模板生成（`packages/web-templates/src/export-html/build.mjs`）：**
  - 产出 `packages/web-templates/src/export-html/dist/export-transcript-document.{js,css}`，并计算二者的 `sha384-` SRI 摘要。
  - 将 `https://unpkg.com/@qwen-code/qwen-code@<semver>/export-transcript-document.{js,css}` 写入 `generated/exportTranscriptDocumentTemplate.ts`。
  - 已支持通过 `QWEN_EXPORT_RENDERER_IDENTITY`、`QWEN_EXPORT_RENDERER_INTEGRITY`、`QWEN_EXPORT_RENDERER_CSS_INTEGRITY` 和 `QWEN_EXPORT_RENDERER_SCHEMA_MAX_VERSION` 进行渲染器委托构建。
- **HTML 安全模型（`packages/web-templates/src/export-html/src/document-index.html`）：**
  - 强制严格 CSP（`default-src 'none'`，`<script>` 和 `<link>` 均带 `nonce`）、`crossorigin="anonymous"` 以及 `integrity="sha384-..."`。
  - 任一资产加载失败或 SRI 校验失败时 fail-closed，展示错误提示。
- **发布工作流：**
  - `.github/workflows/release.yml` 的 `publish` job 已运行在 `environment: production-release` 下并具备 `id-token: write` 权限，负责构建打包、发布 npm，最后创建 GitHub Release（从而触发 `release-vscode-companion.yml`）。
  - `.github/workflows/sync-release-to-oss.yml` 已有成熟的阿里云 OIDC 鉴权（`vars.ALIYUN_OIDC_PROVIDER_ARN`、`vars.ALIYUN_OSS_ROLE_ARN`）与 `ossutil` 上传链路，目标桶为 `vars.ALIYUN_OSS_BUCKET`（默认 `qwen-code-assets`），公网访问前缀为 `vars.ALIYUN_OSS_PUBLIC_BASE_URL`（默认 `https://qwen-code-assets.oss-cn-hangzhou.aliyuncs.com`）。
  - `.github/workflows/release-vscode-companion.yml` 在 `prepare` job 中执行 `Verify published export renderer`，对 `unpkg.com` 进行长达 2400 秒（40 分钟）的轮询校验。

## 目标

1. **彻底消除 20–30 分钟的 npm/unpkg 发布等待**，让 `release-vscode-companion.yml` 及后续下游发布流程不再受 npm 审核队列阻塞。
2. **解耦导出渲染器托管与 npm/unpkg**：在 `release.yml` 创建 GitHub Release 之前，将 `export-transcript-document.{js,css}` 直接上传至阿里云 OSS 并完成就绪校验。
3. **采用基于 `sha384` 的内容寻址不可变 URL**：URL 与 SRI 摘要一一绑定，未变更的资产（特别是 CSS）跨版本自动去重并永久命中浏览器缓存。
4. **保持安全模型与兼容性零退化**：保留严格 CSP、`sha384` SRI、`crossorigin="anonymous"`、本地 `file://` 打开（`Origin: null` CORS）、委托构建机制，以及历史已导出 HTML 的正常打开。
5. **过渡期保留 npm 包内原有资产**：不立即从 `@qwen-code/qwen-code` npm 包中移除 `export-transcript-document.{js,css}`，确保现有脚本和外部消费者平滑过渡。

## 范围边界

### 本次范围

- 修改 `packages/web-templates/src/export-html/build.mjs`，生成基于内容哈希的 OSS URL，并支持 `QWEN_EXPORT_RENDERER_BASE_URL` 覆盖。
- 为阿里云 OSS 上传提供显式 HTTP 元数据头（`Cache-Control`、`Content-Type`）及“已存在即跳过”的幂等上传能力。
- 在 `.github/workflows/release.yml` 的 `publish` job 中、`Create GitHub Release and Tag` 之前增加导出渲染器上传与校验步骤。
- 更新 `.github/workflows/release-vscode-companion.yml` 的 `Verify published export renderer`，改为校验 OSS URL（含 CORS 头与逐字节 `cmp`），重试预算由 40 分钟缩减至约 60 秒。
- 同步更新受 URL 格式及 workflow 变更影响的单测、契约测试与 workflow 元测试。

### 非本次范围（后续工作）

- 为 `qwen-code-assets` 接入独立自定义全球 CDN 域名（本次仅让 `QWEN_EXPORT_RENDERER_BASE_URL` 作用于构建期 URL 生成与 OSS 发布；预览与 Web Shell CSP 仍固定在默认域名，后续切换时需另起改动同步这两处）。
- 从 `@qwen-code/qwen-code` npm tarball 中移除 `export-transcript-document.{js,css}`（可瘦身约 4.1 MB，留待过渡期结束后单独清理，本次落地时需创建独立的跟踪 GitHub Issue）。
- 修改 `EXPORT_TRANSCRIPT_RENDERER_VERSION` 格式（`<semver>+<16-hex-build-id>`）或 V1/V2 会话导出信封 schema。
- 修改 `integration-tests/chat-transcript-document.test.ts` 中钉死的 `0.28.3` 历史版本兼容性测试（该用例专门用于验证历史 V1 渲染器，继续沿用 unpkg/npm 路径）。

## 总体方案

### 1. 内容寻址 URL 规范

每个资产的 URL 直接由其 `sha384` SRI 摘要推导：

```text
<baseUrl>/sha384-<hex32>/export-transcript-document.js
<baseUrl>/sha384-<hex32>/export-transcript-document.css
```

说明：

- `<baseUrl>` 默认值为：
  ```text
  https://qwen-code-assets.oss-cn-hangzhou.aliyuncs.com/export-renderer
  ```
  构建时可通过 `QWEN_EXPORT_RENDERER_BASE_URL` 覆盖（自动去除末尾 `/`，并校验必须是合法 `https:` URL，不允许带认证信息、query 或 fragment）。
- `<hex32>` 为 `sha384-<base64>` 解码后原始字节的十六进制前 32 位小写字符（128 bit）：
  ```js
  function integrityToHashSegment(integrity) {
    const base64 = integrity.slice('sha384-'.length);
    return `sha384-${Buffer.from(base64, 'base64').toString('hex').slice(0, 32)}`;
  }
  ```

### 2. 构建期生成（`packages/web-templates/src/export-html/build.mjs`）

- 在拼接 URL **之前**先确定 `documentRendererIntegrity` 和 `documentRendererCssIntegrity`（本地构建直接计算；委托构建则由 `QWEN_EXPORT_RENDERER_INTEGRITY` 和 `QWEN_EXPORT_RENDERER_CSS_INTEGRITY` 传入）。
- 使用 `integrityToHashSegment(...)` 与 `rendererBaseUrl` 生成 `documentRendererUrl` 和 `documentRendererCssUrl`。
- 同步在产物目录输出一份轻量清单 `packages/web-templates/src/export-html/dist/export-transcript-renderer-manifest.json`，记录每个资产的文件名、OSS 对象键（`export-renderer/sha384-<hex32>/export-transcript-document.{js,css}`）、完整公网 URL 与 `sha384` 摘要。`release.yml` 和 `release-vscode-companion.yml` 均直接读取该清单，避免在 shell 中重复维护 URL 拼接逻辑。

### 3. 阿里云 OSS 桶配置与上传语义

#### 桶级一次性前置配置（`qwen-code-assets`）

用户通常直接从本地磁盘双击打开导出的 HTML（`file://...`）。对于带 `crossorigin="anonymous"` 的 `<script>` 和 `<link>`，Chromium 会发送 `Origin: null`。为使 SRI 校验通过，`qwen-code-assets` 桶必须配置如下 CORS 规则：

- **允许来源（Allowed Origins）：** `*`
- **允许方法（Allowed Methods）：** `GET`、`HEAD`
- **允许头（Allowed Headers）：** `*`
- **缓存时间（Max Age）：** `86400`

#### 上传脚本与响应头

新增专用脚本 `scripts/publish-export-renderer-oss.js`（复用 `scripts/upload-aliyun-oss-assets.js` 与 `scripts/release-script-utils.js` 中的重试和超时能力）：

1. 读取 `packages/web-templates/src/export-html/dist/export-transcript-renderer-manifest.json`，在触达 OSS 前先校验本地文件的 `sha384` 与清单完全一致。
2. 对每个资产（`.js` 和 `.css`）：
   - 先携带 `Origin: null` 探测目标公网 URL。若已返回 HTTP `200`、`Access-Control-Allow-Origin: *` 且字节 `sha384` 完全匹配，则**跳过上传**（幂等快路径；只要样式未变，每次发版 CSS 都会直接命中跳过）。
   - 否则通过 `ossutil cp` 上传，并设置：
     - `--acl public-read`
     - `--meta Cache-Control:public,max-age=31536000,immutable#Content-Type:<type>`
       - `.js` → `application/javascript; charset=utf-8`
       - `.css` → `text/css; charset=utf-8`
3. 上传完成后，携带 `Origin: null` 发起公网拉取校验，确认：
   - HTTP 状态码为 `200`
   - 响应头包含 `Access-Control-Allow-Origin: *`
   - 下载内容与本地文件逐字节一致（`sha384` 相等）。

### 4. 发布工作流编排

#### `.github/workflows/release.yml`（`publish` job）

在 `Build Bundle and Prepare Package` **之后**、`Create GitHub Release and Tag` **之前**，新增 `Publish export renderer to Aliyun OSS` 步骤，执行条件为：

```yaml
if: >-
  ${{
    github.repository == 'QwenLM/qwen-code' &&
    needs.prepare.outputs.is_dry_run == 'false'
  }}
```

执行流程：

1. 安装固定版本与 SHA-256 校验的 `ossutil`（与 `sync-release-to-oss.yml` 保持一致）。
2. 通过 `aliyun/configure-aliyun-credentials-action` 使用 `vars.ALIYUN_OIDC_PROVIDER_ARN` 与 `vars.ALIYUN_OSS_ROLE_ARN` 完成 OIDC 鉴权（`publish` job 已具备 `environment: production-release` 与 `id-token: write`）。
3. 写入临时 `.ossutilconfig` 并执行 `node scripts/publish-export-renderer-oss.js`。
4. 通过 `trap` 在步骤退出时立即清理临时 `.ossutilconfig`。

由于该步骤发生在 `Create GitHub Release and Tag` **之前**，在 `release: published` 事件触发 `release-vscode-companion.yml` 时，渲染器资产已经 100% 在 OSS 上线并通过校验。

#### `.github/workflows/release-vscode-companion.yml`（`prepare` job）

将 `Verify published export renderer` 中长达 40 分钟的 `unpkg.com` 轮询替换为秒级 OSS 校验：

- 从 `packages/web-templates/src/export-html/dist/export-transcript-renderer-manifest.json` 读取预期 URL（支持 `ALIYUN_OSS_PUBLIC_BASE_URL`）。
- 携带 `-H 'Origin: null'` 校验 HTTP `200`、`Access-Control-Allow-Origin: *` 以及与本地构建文件的逐字节 `cmp`。
- 重试预算由 2400 秒缩减为短窗口重试（`--retry 5 --retry-delay 5 --retry-all-errors --retry-max-time 60`），仅用于吸收偶发网络抖动。
- 继续保留在 `prepare` 中：耗时约 2 秒即可起到快速阻断（fail-fast）作用，避免在资产异常时拉起 5 平台构建矩阵。

## 关键设计决策与权衡

| 决策点                               | 选定方案                                                                | 理由                                                                                                                                                                                                |
| :----------------------------------- | :---------------------------------------------------------------------- | :-------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| URL 寻址键                           | 基于 SRI 推导的 `sha384-<hex32>`                                        | URL 与 SRI 数学绑定，用于本地构建（发布到 OSS）的资产；委托构建仍沿用按版本寻址的 unpkg URL；CSS 未变更时跨版本自动去重；天然适配 1 年 `immutable` 缓存。                                           |
| 默认托管域名                         | `https://qwen-code-assets.oss-cn-hangzhou.aliyuncs.com/export-renderer` | 直接复用现有生产 OSS 桶和 OIDC 凭证，零运维阻塞；`QWEN_EXPORT_RENDERER_BASE_URL` 作用于构建期 URL 生成与 OSS 发布，预览与 Web Shell CSP 仍固定在默认域名，未来自定义 CDN 域名需另起改动同步这两处。 |
| 上传时机                             | `release.yml` 的 `publish` job 内、`Create GitHub Release and Tag` 之前 | 保证 `release: published` 扇出到 `release-vscode-companion.yml` 时资产已就绪，不引入新的跨 workflow 竞态。                                                                                          |
| 校验位置                             | 留在 `release-vscode-companion.yml` 的 `prepare`                        | 无传播等待后仅需约 2 秒，留在 `prepare` 可在拉起 5 平台编译前快速失败。                                                                                                                             |
| npm 包内资产                         | 过渡期继续保留 `export-transcript-document.{js,css}`                    | 零破坏性变更，兼容既有脚本、镜像与历史用例；待稳定运行后可在后续 PR 中移除瘦身。                                                                                                                    |
| `EXPORT_TRANSCRIPT_RENDERER_VERSION` | 保持 `<semver>+<16-hex-build-id>` 不变                                  | 兼容现有信封 schema、`document-main.tsx` 版本守卫及 `export-artifact-contract.test.ts`，避免无谓改动。                                                                                              |

## 约束与风险

1. **OSS 桶 CORS 未配置（关键前置条件）：**
   - 若 `qwen-code-assets` 对 `Origin: null` 未返回 `Access-Control-Allow-Origin: *`，用户从本地双击打开导出 HTML 时浏览器会拦截加载并落入 fail-closed 错误页。
   - **缓解措施：** `publish-export-renderer-oss.js` 与 `release-vscode-companion.yml` 都会显式发送 `Origin: null` 并校验 `Access-Control-Allow-Origin: *`，缺失时立即失败；合入前需先确认桶 CORS 配置。
2. **海外访问 `oss-cn-hangzhou` 的首屏延迟：**
   - 中国大陆以外用户首次打开导出 HTML 时需从杭州 OSS 拉取资产（开启压缩后约 900 KB）。
   - **缓解措施：** 1 年 `immutable` 缓存确保二次打开瞬时命中；`QWEN_EXPORT_RENDERER_BASE_URL` 仅作用于构建期 URL 生成与 OSS 发布，后续切换全球 CDN 自定义域名还需另起改动同步预览与 Web Shell CSP。
3. **OSS 凭证安全与 workflow 体积控制：**
   - `release.yml` 受 `.github/workflows/.size-baseline` 及 `scripts/tests/release-*.test.js` 约束，上传与校验逻辑封装进 `scripts/publish-export-renderer-oss.js`，保持 YAML 精简。
   - 临时 `ossutil` 配置文件放在 `RUNNER_TEMP` 下，使用 `umask 077` 并在步骤结束时清理。
4. **对未发布 ref 手动 `workflow_dispatch` 触发 `release-vscode-companion.yml`：**
   - 若直接针对尚未发版的 `main` 触发，对应字节尚未上传到 OSS，`Verify published export renderer` 会快速失败（与当前 unpkg 的 fail-closed 语义一致，只是从 40 分钟缩短到 60 秒）；需要指向已发布渲染器的 preview/dry-run 构建可通过 `QWEN_EXPORT_RENDERER_*` 委托。

## 验证计划

1. **合入前 OSS 桶预检：**
   - 确认 `qwen-code-assets` 已配置允许 `Origin: *` 与 `GET`/`HEAD` 的 CORS 规则，并通过 `curl -I -H 'Origin: null'` 实测验证。
2. **单元测试与契约测试：**
   - `packages/cli/src/ui/utils/export/formatters/html.test.ts`：验证生成的 HTML 引用 `<baseUrl>/sha384-<hex32>/export-transcript-document.{js,css}`、支持 `QWEN_EXPORT_RENDERER_BASE_URL`，且委托构建行为不变。
   - `integration-tests/export-artifact-contract.test.ts`：更新预期的渲染器 URL 断言。
   - 新增 `scripts/tests/publish-export-renderer-oss.test.js`：覆盖清单校验、已存在跳过、带 `--meta` 头的重试上传，以及 `Access-Control-Allow-Origin: *` 或 `sha384` 不匹配时的失败阻断。
   - Workflow 元测试：检索所有引用 `release.yml` 与 `release-vscode-companion.yml` 的 `scripts/tests/*.test.js`（含 `scripts/tests/release-fanout-workflows.test.js`、`scripts/tests/install-script.test.js`）并同步更新。
3. **端到端验证与首个正式版本观测：**
   - 在 Chromium 中通过 `file://` 打开指向 OSS 资产的导出 HTML，确认无 CSP/CORS 报错且完整渲染。
   - 合入后首个正式版本发版时，确认 `release-vscode-companion.yml` 的 `Verify published export renderer` 在数秒内完成，不再等待 ~30 分钟。

## 验收标准

- [ ] `build.mjs` 默认生成 `https://qwen-code-assets.oss-cn-hangzhou.aliyuncs.com/export-renderer/sha384-<hex32>/export-transcript-document.{js,css}`，并支持通过 `QWEN_EXPORT_RENDERER_BASE_URL` 覆盖。
- [ ] `build.mjs` 在产物目录同步输出 `export-transcript-renderer-manifest.json`。
- [ ] `release.yml` 在 `Create GitHub Release and Tag` 之前完成阿里云 OSS 上传与公网校验（HTTP 200 + `Access-Control-Allow-Origin: *` + `sha384`）。
- [ ] `release-vscode-companion.yml` 改为校验 OSS URL，重试预算 ≤60 秒且不再依赖 `unpkg.com`。
- [ ] 过渡期内 `@qwen-code/qwen-code` npm 包继续保留 `export-transcript-document.{js,css}`，并记录一个后续跟踪 GitHub Issue 用于过渡期结束后从 npm 包中移除。
- [ ] 导出的 HTML 文件在 Chromium 中通过 `file://` 打开无任何 CSP 或 CORS 报错。
- [ ] 所有受影响的单元测试、契约测试与 workflow 元测试通过。

## 待确认问题

- **自定义 CDN 域名节奏：** 若近期计划上线独立全球 CDN 域名（例如 `assets.qwen-code.ai`），是先用 `qwen-code-assets.oss-cn-hangzhou.aliyuncs.com` 上线再切默认域名，还是等新域名就绪后一次切换？（本方案按先用现有 OSS 域名上线设计。）
- **OSS 桶 CORS 配置（已完成并实测生效）：** 已于 2026-12-08 在 `qwen-code-assets` 桶上新增 CORS 规则（`AllowedOrigin: *`、`AllowedMethod: GET, HEAD`、`AllowedHeader: *`），同时保留了原有 `https://qwen-know-how.io.alibaba-inc.com` 规则，实测 `Origin: null` 请求已返回 `Access-Control-Allow-Origin: *`。CI 侧有意不执行 `ossutil cors --method put`（该命令为整桶覆写，可能冲掉同桶其他规则），而是由 `publish-export-renderer-oss.js` 在每次发布时强校验响应头兜底。
