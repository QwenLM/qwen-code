# 均衡两个 Linux 单元测试分片

[English](2026-12-12-linux-unit-sharding.md) | [简体中文](2026-12-12-linux-unit-sharding.zh-CN.md)

## 问题与范围

[运行 48975708186](https://github.com/QwenLM/qwen-code/actions/runs/48975708186)
的两个分片各收集了 849 个 CLI 文件，CLI 耗时分别为 22 分 20 秒和 28 分 31 秒。
两次上传各包含 33 份报告，分别用时 120 秒和 131 秒，主要耗时发生在输出文件数之前。
两台宿主机负载也有差异。历史回放无法测出 CI 实际能节省多少时间。

保留两个任务、worker 上限、重试、测试范围、覆盖率策略和必需检查。暂缓调整
Runner 池和分片数量。

## 分配与报告

CLI、core 和 web-shell 在设置了 `UNIT_TEST_SHARD` 时选择新分片器。对于两个分片，
按历史秒数降序排列本次发现的文件，同权重按含包名的相对路径排序。依次取出每对文件，
较耗时的交给当前累计权重较小的分片，另一个交给对侧。落单的最后一个文件分给较轻的一侧。
JUnit 不包含收集开销，因此采用配对方式将文件数差控制在一个以内。未计时的文件权重为零，
仍然参与分配。分片内的执行顺序继续由 Vitest 决定。两个 Runner 必须发现同一组相对路径。
分配结果不依赖实时下载、本地缓存或检出目录的绝对路径。

任务摘要从已有批量日志中提取每个工作区首次运行的 Vitest 耗时。没有耗时记录就不展示该行。
重试仍可在日志中查看。主、辅两路并行执行。上传原始 XML 和生成徽章使用相同的固定层级路径。
增加新层级的工作区时，同步更新两组路径和工作流测试。

## 刷新权重

至少选择三次不同的、完整成功的 ECS Linux PR 运行，每次取齐两个分片。下载前确认两个任务
都在 ECS 上运行。离线脚本会读取与 ZIP 一起保存的运行元数据，拒绝 ID 不匹配、非 PR 事件、
未成功的运行，以及缺少任一受跟踪包报告的归档。首次取样使用 48967206410、48972596238、
48973548381。请在七天保留期内下载。

```bash
dir=$(mktemp -d)
runs=(48967206410 48972596238 48973548381)
for run in "${runs[@]}"; do
  gh api "repos/QwenLM/qwen-code/actions/runs/$run" \
    --jq '{id, event, conclusion}' > "$dir/$run.json"
  for shard in 1 2; do
    id=$(gh api "repos/QwenLM/qwen-code/actions/runs/$run/artifacts" \
      --jq ".artifacts[] | select(.name == \"test-results-22.x-ubuntu-latest-shard-$shard\") | .id")
    gh api "repos/QwenLM/qwen-code/actions/artifacts/$id/zip" > "$dir/$run-$shard.zip"
  done
done
python3 scripts/ci/refresh-unit-weights.py "$dir" "${runs[@]}"
```

核对输出后再替换 `scripts/ci/linux-unit-weights.json`。仅保留至少观测三次、
中位耗时至少 10 秒的文件，权重取中位数并舍入到整秒。慢文件变化或分片差距持续存在时更新。
重命名的文件初始权重为零，过期记录无法把文件加入测试范围。

## 验收与回退

- 使用不同检出目录和发现顺序，验证两个分片互不重叠且并集与原始集合完全一致。
  用独立 PR 制品回放，比较各分片的 JUnit 秒数之和。该指标仅估计分配均衡程度。
- 确认制品保留所有原始报告路径且没有依赖目录副本。使用失败批次验证耗时表和原始退出码。
- 对比同类完整运行中较慢任务的中位耗时和 p95、上传耗时、排队时间与失败率。
  区分 push 和 PR，检查整个运行期间的宿主机负载。如需恢复默认分片，同时移除三份
  Vitest 配置中的 sequence 设置和对应导入。
