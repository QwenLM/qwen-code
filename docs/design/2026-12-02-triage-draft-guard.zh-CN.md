# Triage 落稿守卫：预 agent 信任边界之后的委托式校验

[English](2026-12-02-triage-draft-guard.md) | [简体中文](2026-12-02-triage-draft-guard.zh-CN.md)

- 状态：已实现
- 日期：2026-12-02
- 范围：`.github/workflows/qwen-triage.yml`（triage + publish-triage 车道）、`.github/scripts/triage-publish.mjs`（`--validate-only` 臂）、`.qwen/skills/triage/SKILL.md`、workflow 钉点测试

## 问题

run [46774186209](https://github.com/QwenLM/qwen-code/actions/runs/46774186209)（PR #18914）里，triage agent 跑完完整评审，却把所有草稿写进 `/__w/temp/triage-drafts`，而非注入的 `QWEN_TRIAGE_DRAFT_DIR`（`/__w/_temp/triage-drafts`）——`write_file` 绝对路径少写一个下划线。`Upload triage drafts` 因 `if-no-files-found: warn` + `continue-on-error` 只发警告就绿了，triage job 全绿，红灯落在 `publish-triage`（"The triage agent succeeded but produced no drafts"）——离成因隔一个 job，失败 job 里没有任何指向 agent 错误的线索。

守卫把这种形态在 triage job 内判红。两条约束塑造了设计：

1. **不得复述 publisher 契约。** 用 bash 复述 `validateDrafts` 会双向漂移（对 `./` 前缀与内部归一引用误拒；对 pretty-printed JSON 与无 body 的 `upsert-comment` 误放）。守卫改为委托 publisher 自己的校验器。
2. **不得以 root 执行 agent 可控字节。** triage job 把工作区（含 `.git`）交给 agent 用户；守卫以 root 运行。任何在守卫期从 agent 可写 object store 提取的校验器都可被伪造。

## 威胁模型

- **伪造 loose object。** `git show` 不校验 loose object 哈希。`Prepare agent context` 把 `$GITHUB_WORKSPACE`（含 `.git`）chown 给 `node` 后，被注入的 agent 可覆盖已提交 `triage-publish.mjs` 的 loose object；`git show` 返回载荷，root 守卫会执行它。载荷可后台常驻（Sanitize 只杀 `node` 用户进程），再从同一容器里后续 `Finalize` 步的环境读取写 PAT。
- **暂存目录改名。** ECS 池上 `$RUNNER_TEMP` 是 uid 1000 mode 755，agent 也是 uid 1000。`$RUNNER_TEMP` *内部*的 0700 root 目录保护内容却不保护名字：`rename(2)`/`unlink(2)` 需要的是**父目录**写权限，而非条目本身。agent 可把暂存目录整体改名挪走、再用同名目录放自己的 `triage-publish.mjs`。这与 `/flake-gate` 记录的防御相同（`GATE_HOME=/flake-gate` 置于容器根）。

## 设计

### 容器根、agent 运行前预物化

`Stage triage validator` 在 `Prepare agent context` chown 工作区**之前**、从纯净检出运行：

```bash
VDIR=/triage-validator
rm -rf -- "$VDIR"
install -d -m 0700 -o root -g root "$VDIR"
for f in triage-publish.mjs assign-issue-owner.mjs triage-draft-guard.sh; do
  git show "${GITHUB_SHA}:.github/scripts/$f" > "$VDIR/$f"
done
chmod 400 "$VDIR/triage-publish.mjs" "$VDIR/assign-issue-owner.mjs" "$VDIR/triage-draft-guard.sh"
```

容器内 `/` 是 root:root 755——agent 无法在其下创建、删除或改名条目，故该 home 由构造即处于 PR 可控范围之外，没有需要复查的 TOCTOU 窗口。先 `rm -rf`：温镜像上重试的 job 不得沿用早前的树。守卫步是薄调用 `bash "$VALIDATOR_DIR/triage-draft-guard.sh"`；该暂存脚本体（为守住体积闸而移出 workflow YAML）跑存在/污染/kind 检查，再 `node "$VALIDATOR_DIR/triage-publish.mjs" --validate-only`，绝不碰 object store。

### 委托而非复述

`triage-publish.mjs` 新增 `--validate-only --target-kind <pr|issue>` 臂，运行与 publish 路径相同的 `validateDrafts`，无 GitHub 读取、无写入。守卫调用它；动作级校验（marker、字段、体积上限）仍归 publisher。`--target-kind` 取自事件表达式；`workflow_dispatch` 用只读 `gh api` GET 判定，令牌为 `GH_TOKEN: secrets.GITHUB_TOKEN`（用 `secrets.GITHUB_TOKEN` 拼写而非 `github.token`，因为 `.github/scripts/qwen-triage-workflow.test.mjs` 的令牌隔离扫描把字面 `github.token` 子串保留给三个 PAT 兜底写步骤）。查询失败经 `|| KIND=''` 走到显式 `Triage target unresolved` 注解，而非在 `set -e` 下于赋值处中止。

### 顺序契约

triage job 步骤顺序：`Check triage response` → `Sanitize triage drafts` → `Verify triage drafts` → `Finalize triage status comment` → `Upload triage drafts` → `Restore workspace ownership after agent`。

- **Sanitize 在守卫前**：守卫校验的正是 `upload-artifact` 携带的内容（符号链接等非普通文件已剥除），而非 transport 前的目录。Sanitize 保持 `always()` + 污染丢弃后 exit-0；它发布 `dropped=tainted`，使守卫专门点名该成因，而非误归因为路径笔误。
- **守卫在 Finalize 前**：守卫失败使 `job.status=failure`，生命周期评论显示「提前结束」而非「已完成」。
- **守卫 `success()`** 镜像 publisher 的 `TRIAGE_RESULT=success` 闸；失败/超时的 agent 仍经 `always()` 步上传已写草稿。
- **`drafts_verdict` output**（`steps.drafts.outcome`）喂 publish 闸：`TRIAGE_RESULT=success` 或 `drafts_verdict=failure` 走 produced-no-drafts 的 **error** 臂；**warning** 臂留给守卫没跑的情形（超时/取消 → `skipped`）。

### transport 忠实

- `Upload triage drafts` 设 `include-hidden-files: true`，守卫接受的 `bodies/.stage-1.md` 会被携带。
- 守卫与 publish 步在校验/发布前都跑 `mkdir -p …/bodies 2>/dev/null || true`：`upload-artifact` 带文件不带空目录，无正文集（`labels`/`close-*`）下载后没有 `bodies/`。`|| true` 让名为 `bodies` 的文件/符号链接走到 `validateDrafts` 精确的 fail-closed 诊断，而非在 `set -e` 下死于 `mkdir`。
- `Restore workspace ownership after agent`（always()）在每种结局（含守卫被跳过）跑 `rm -rf /triage-validator`。

### skill 路径规则

`DRAFT_DIR` 是 setup 围栏的 shell 局部变量；每次 `run_shell_command` 都是新 shell。围栏自己打印 `DRAFT_DIR=<path>`；绝对路径工具（`write_file`、`edit`）逐字复制该打印字符串，shell 追加把路径作为独立语句写在重定向之前（`DRAFT_DIR=/…/triage-drafts; jq -cn … >> "$DRAFT_DIR/actions.jsonl"`）。前缀赋值（`DRAFT_DIR=… jq … >> "$DRAFT_DIR/…"`）不可用：bash 先展开重定向再应用前缀赋值，故仍写到 `/actions.jsonl`。

## 验证

`scripts/tests/qwen-triage-workflow.test.js`（`triage draft presence guard`）对真实 git 夹具重放真实的 staging→sanitize→守卫序列，含伪造 loose object（载荷不被执行）、dispatch gh 桩令牌门、污染丢弃与 transport 形态、容器根 home 钉点。`triage-publish.test.js` 钉住 `--validate-only` 臂。node `--test` 孪生的令牌隔离扫描保持绿。

## 残余边界

- 暂存校验器以 root 运行但只读草稿并校验（无网络、无写入），来自 agent 无法触碰的纯净预物化副本。
- 文档化的 Duplicate Guard 无操作退出保持既有 run 级结局；守卫把它列为可能成因。
- `qwen-triage.yml` 已接近 workflow 体积绝对闸；详细理由放在本文档而非 YAML 注释，以回收余量。
