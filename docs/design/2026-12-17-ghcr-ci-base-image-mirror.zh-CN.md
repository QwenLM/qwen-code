# CI 与发布基础镜像的 GHCR 镜像同步设计

[English](./2026-12-17-ghcr-ci-base-image-mirror.md) | [简体中文](./2026-12-17-ghcr-ci-base-image-mirror.zh-CN.md)

## 问题背景

GitHub-hosted runner 共享出口 NAT IP，经常撞到 Docker Hub 的匿名拉取限流
（如 `auth.docker.io/token` 返回 `429 Too Many Requests`，或
`registry-1.docker.io` 出现瞬时 `unauthorized`）。发布运行 `49905358377`
（`#20978`）中，两个 Linux 音频预构建任务都在编译开始前因匿名拉取失败而中断。

PR `#20979` 通过摘要锁定与公共镜像源回退（`mirror.gcr.io`、`public.ecr.aws`）
为 `audio-capture-prebuilds.yml` 做了紧急止血，但仍存在三类结构性缺口：

1. **第三方公共匿名源无 SLA**：`mirror.gcr.io` 定位是 GCP 内部 pull-through
   cache，对外部 CI 流量无可用性承诺；`public.ecr.aws` 同样存在按 IP 的匿名限流。
   此外，上游 Debian 安全重建覆盖 tag 后，第三方缓存可能驱逐无 tag 的旧摘要。
2. **`docker image inspect` 的 `tag@digest` 复合写法兼容性风险**：
   `repo:tag@sha256:...` 在旧版 `overlay2` 存储驱动下通常可用，但在新版
   containerd image store 下可能返回 `No such image`（因为 `docker pull` 仅以规范
   `repo@sha256:...` 记录 `RepoDigests`），导致缓存探测失效。
3. **全仓暴露面未统一收口**：`Dockerfile`、`qwen-code-pr-review.yml` 的 fork
   隔离车道以及 `desktop-release.yml` 仍在 GitHub-hosted runner 上直接拉取 Docker Hub
   基础镜像。

## 目标与范围

- 将仓库锁定摘要的上游基础镜像字节级无损同步至自有 GitHub Container Registry
  命名空间（`ghcr.io/qwenlm/qwen-code-mirror/<repo>`），保持 OCI manifest 摘要
  完全一致。
- 不引入任何外部新 secret（在 `QwenLM/qwen-code` 内直接使用带 `packages: write`
  权限的 `GITHUB_TOKEN`）。
- 保障国内自托管 ECS runner（`ecs-qwen`、`ecs-review`、`ecs-qwen-release-host`）
  的热路径性能，自托管环境继续优先走 Docker Hub / 宿主机镜像加速。
- 采用两阶段零中断切换，避免在 GHCR 镜像完成首次同步并确认公开可见前，
  `container: image:` 或 `Dockerfile` 作业因 `403 denied` / `404 manifest unknown`
  大面积失败。

## 方案设计

### 1. 声明式基础镜像清单（`.github/ci-base-images.json`）

统一维护所有需要同步到 GHCR 的 Docker Hub 官方库镜像，每条记录包含：

- `id`：稳定标识，支持按 `--image` 定向同步。
- `upstream` / `upstreamTag`：上游 Docker Hub 仓库与人类可读 tag。
- `mirrorRepo` / `mirrorTag`：目标 GHCR 路径
  `ghcr.io/qwenlm/qwen-code-mirror/<mirrorRepo>:<mirrorTag>`。
- `digest`：不可变的 `sha256:<64位十六进制>` OCI index/manifest 摘要。
- `consumers`：使用该摘要的仓库文件路径（由 `scripts/tests/ci-base-images.test.js`
  强制校验一致性，防止摘要静默漂移）。

### 2. 摘要保真同步脚本与工作流

- `.github/scripts/sync-ci-base-images.mjs`（零依赖 ESM）先通过
  `skopeo inspect --raw` 读取目标 tag 的原始 manifest 字节并计算 SHA-256；若已
  与 `digest` 完全一致则直接跳过（幂等 no-op）。
- 目标缺失或摘要不匹配时，按顺序从 `mirror.gcr.io` → `public.ecr.aws` →
  `docker.io` 执行 `skopeo copy --all --preserve-digests --retry-times 2`。
  `--all --preserve-digests` 保证多架构索引原样复制，任何摘要改写都会显式失败。
- 复制完成后，脚本分别校验 GHCR 上的 tag 与规范 `repo@digest` 引用，确认 SHA-256
  严格等于 `digest`。
- `.github/workflows/sync-ci-base-images.yml` 仅在 `QwenLM/qwen-code` 的
  `ubuntu-latest` 上运行，支持 `main` 分支上清单、同步脚本或工作流变更时自动触发，以及带
  `image` / `dry_run` 参数的 `workflow_dispatch`。

### 3. GHCR 优先与规范 `repo@digest` 拉取

在 `.github/workflows/audio-capture-prebuilds.yml` 中：

- 所有候选引用去掉 `:22.22.3-bookworm` tag 后缀，统一改用纯规范
  `repo@sha256:...` 引用，确保 `docker image inspect`、`docker pull`、`docker run`
  在 `overlay2` 与 containerd image store 下行为一致。
- GitHub-hosted runner 优先拉取 `ghcr.io/qwenlm/qwen-code-mirror/node@sha256:...`，
  自动回退至 `mirror.gcr.io` → `public.ecr.aws` → Docker Hub，确保 Phase 1 合入后
  即使尚未完成首次同步也不会中断发布。
- 自托管 runner 保持 `node@sha256:...` 第一顺位（继续命中宿主机 Docker 镜像代理），
  失败时再回退至 GHCR → `public.ecr.aws` → `mirror.gcr.io`。

## 两阶段上线计划

### 第一阶段（本改动 —— 零中断底座）

1. 合入 `.github/ci-base-images.json`、`.github/scripts/sync-ci-base-images.mjs`、
   `.github/workflows/sync-ci-base-images.yml`、契约测试，以及
   `.github/workflows/audio-capture-prebuilds.yml` 的 GHCR 优先规范摘要拉取改造。
2. 合入 `main` 后，由 `Sync CI Base Images to GHCR` 工作流首次同步
   `ghcr.io/qwenlm/qwen-code-mirror/node` 与
   `ghcr.io/qwenlm/qwen-code-mirror/fedora`。
3. 在 GitHub 组织/包设置中确认两个 GHCR 包的可见性为 **Public**（新建 GHCR 包
   默认可能为私有，取决于组织策略），并验证匿名 `docker manifest inspect` 均可命中。

### 第二阶段（后续 PR —— 切换无回退消费方）

确认 GHCR 匿名拉取就绪后，移除每周定时同步，保留手动触发以便修复。

1. 将 `.github/workflows/qwen-code-pr-review.yml` 的 fork 容器镜像、Issue 跟进容器、
   `Dockerfile` 的两个阶段以及桌面版构建和 RPM 验证使用的 Fedora 镜像
   切换为 `ghcr.io/qwenlm/qwen-code-mirror/<repo>@<digest>`。
2. 实测国内 ECS 到 `ghcr.io` 的拉取稳定性后，再评估纯 ECS 车道
   （`pnpm-store.yml`、`verify-maven-repo.yml`、`qwen-triage.yml`）是否迁移或继续
   使用宿主机本地缓存镜像。

## 风险与约束

- **新建 GHCR 包默认私有**：在确认公开可见前，`audio-capture-prebuilds.yml` 可安全
  回退到 `mirror.gcr.io`；第二阶段必须等待匿名拉取验收通过后再切换。
- **版本升级同步纪律**：升级基础镜像版本时，需先更新 `.github/ci-base-images.json`
  并在 `main` 上同步出新摘要，再让无回退消费方引用新摘要。

## 验证计划

- `scripts/tests/ci-base-images.test.js`：校验清单 schema、消费方摘要一致性、工作流
  权限与防注入契约、幂等跳过、多上游源回退、`--all --preserve-digests` 参数、
  复制后摘要不匹配报错与 `dry-run` 只读行为。
- `scripts/tests/downstream-release-runners.test.js`：逐字执行 `Build Linux prebuild`
  脚本，覆盖托管 GHCR 优先、GHCR 缺失回退、自托管 Hub 优先、本地缓存复用、瞬时重试、
  拉取超时回退与 daemon 卡死快速失败路径。
- `scripts/tests/action-pins.test.js` 与 `scripts/tests/workflow-size.test.js`：
  确认全部 action 仍按 commit SHA 锁定，且 `.size-baseline` 已登记新增工作流。
