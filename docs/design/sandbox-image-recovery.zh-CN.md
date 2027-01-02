# 恢复缺失的沙箱镜像

[English](sandbox-image-recovery.md) | [简体中文](sandbox-image-recovery.zh-CN.md)

## 问题

在 [#9961](https://github.com/QwenLM/qwen-code/issues/9961) 中，Docker 拉取 `ghcr.io/qwenlm/qwen-code:0.22.0` 时报告 `manifest unknown`。随后 CLI 建议检查网络，并提示进程重启失败。排查 CI 任务失败的人员需要知道缺失的确切标签以及恢复方法。

## 设计

`packages/serve/src/sandbox.ts` 已经会检查本地镜像、实时输出拉取进度，并保留标准错误输出直至拉取进程退出。只有拉取带版本号的 Qwen Code 镜像失败，且错误明确指出清单缺失时，才显示恢复提示。精确匹配仓库名，使用现有的 `semver` 依赖校验标签，支持规范的预发布版本。进程被中断、原因不明确、访问受限或网络连接异常时，沿用普通拉取失败的处理方式。若错误信息指出平台不匹配，即使以 `manifest unknown` 结尾，也沿用普通拉取失败的提示。

过滤终端控制字符后，只接受一条完整的清单缺失诊断。其后可附带标准帮助行 `See docker pull --help for usage.`。若有其他非空行，即使是警告，也沿用普通拉取失败的提示，避免在镜像层操作也失败时误导维护者重新发布。

如果诊断中包含镜像名、清单 URL 或标签，必须与请求的引用匹配。`0.403.0` 是合法标签，HTTP 403 响应则属于其他诊断。测试会核对 CLI 包的 `config.sandboxImageUri` 所指定的仓库。恢复工作流只适用于 Qwen Code，自定义宿主使用其他仓库时不会触发此提示。

通过 `FatalSandboxError` 报告缺失的镜像引用。仅凭注册表查询无法确定清单缺失的原因。提示维护者重新运行对应版本的 `build-and-publish-image.yml` 发布任务，或选择对应的 Git 标签，手动触发工作流并设置 `version` 和 `publish=true`。工作流会检出所选引用，因此仅指定版本参数还不够。

`packages/cli/src/utils/relaunch.ts` 直接显示沙箱错误。其他运行错误保留原来的标题。两条路径都会恢复标准输入，并以退出码 1 结束。

## 范围

使用同一启动器的 CI 和交互式调用都能看到该诊断。它不会发布镜像、重试拉取、切换标签或改变沙箱策略。本地开发镜像、浮动标签、摘要引用和自定义仓库保留原有处理建议。自行解析镜像的工作流保持不变。

## 验证

在 `packages/serve/src/sandbox.test.ts` 中模拟分块返回的标准错误输出，覆盖正式版和预发布版。还需覆盖没有明确清单缺失信息的失败、其他注册表，以及拉取成功但再次检查失败的情况。在 `packages/cli/src/utils/relaunch.test.ts` 中检查错误输出、标准输入和退出码。使用记录参数并模拟拉取失败的本地 Docker 替身运行 CLI。整个过程不应启动容器。

## 待确认事项

无。若需识别其他注册表错误，应先提供可复现的失败示例。
