# Qwen Code 内置视频生成工具设计

[English](video-generation.md) | [简体中文](video-generation.zh-CN.md)

**本地实现 · [#21691](https://github.com/QwenLM/qwen-code/issues/21691) · 基线 `05466f8819`**。内置方案和首个供应商仍待维护者确认。本文不修改或依赖 `packages/harness`。

## 1. 决策与边界

新增一个 `video_gen`，由 Core 负责提交和跟踪。CLI 和 Web Shell 共用五种操作和任务记录，每次提交只需一次生成授权。用户可以要求“把刚才那张图做成 5 秒视频”，继续改页面，然后说“把刚才的视频放到首页”。成功的标准是第二次请求能找到原会话里的本地文件，即使期间重启过。

[预装 CLI 插件的提案 #4009](https://github.com/QwenLM/qwen-code/issues/4009) 能较快接入供应商命令。这里选择内置方案的理由是，外部命令返回任务 ID 后进程可能立即退出，Shell 退出码无法表示视频是否已交付。用户点名外部 CLI、Skill 或 MCP 时仍尊重选择，由该工具跟踪任务。内置功能不可用时不阻塞外部路径，也不自动换收费服务。

### 以 `image_gen` 为基线的最小改动

[生图服务](../../packages/core/src/services/image-generation-service.ts)通过 `image` 场景和[订阅网关](../../packages/core/src/qwen/subscription-request.ts)调用订阅模型。`video` 复用场景发现和鉴权机制，用户自配路由独立运行。

| 环节       | 可复用的实现                                                                                                                                                                         | 视频需要的改动                                                                                                               |
| ---------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------- |
| 模型选择   | [Config](../../packages/core/src/config/config.ts) 的 `resolveImageGenerationModel` 使用 `parseVisionModelSetting`、`resolveModelId` 和唯一路由匹配                                  | 直接用两个解析函数。在 `models/video-generation-capability.ts` 内校验视频专用路由与凭证引用，生图订阅特例留在原处。          |
| 工具可用性 | `setImageModel`、`registerImageGenerationTool`、[工具注册表](../../packages/core/src/tools/tool-registry.ts) 和[能力提醒](../../packages/core/src/core/image-generation-reminder.ts) | 增加视频设置和注册分支。提醒按工具名复用路由判断，生图和视频各自记录上次状态。                                               |
| 调用与授权 | [生图工具](../../packages/core/src/tools/image-gen.ts) 使用 `BaseDeclarativeTool`、`Kind.Execute`、`shouldDefer`、默认 `ask` 和可注入服务                                            | 新增视频参数与素材确认摘要。用 `codeModeFields` 返回任务回执，完成前不返回 `outputFile`，无需增加视频专用的 Code Mode 函数。 |
| 文件与产物 | `Storage.assertPathWithinDirectory`、工作区相对路径和[已有视频产物](../../packages/web-shell/client/components/artifacts/artifactUtils.ts)                                           | 保留目录边界检查。流式保存视频和按需返回的尾帧，逐个登记到原会话。生图的 `downloadPng`、整文件内存写入和内联图片只用于生图。 |
| 后台执行   | [后台代理](../../packages/core/src/agents/background-tasks.ts)和 [Shell](../../packages/core/src/services/backgroundShellRegistry.ts) 已有列表与通知，执行状态分别依赖代理与进程     | 复用展示和通知。新增按远程 ID 恢复的会话任务，不启动子进程，不改造通用调度器。                                               |

视频逻辑集中在 Core 的四个文件。`models/video-generation-capability.ts` 解析自定义和订阅模型的路由，`tools/video-gen.ts` 处理参数、确认和提交回执，`services/video-generation-service.ts` 负责能力判断、参数映射和两个协议的提交、查询与取回，`services/video-task-manager.ts` 用一份任务记录管理各产物的恢复和交付。设置、注册和两端接入仍需修改现有文件。首版无需通用媒体基类、协议注册中心或每种操作一个工具。

第一版面向交互式 CLI 与基于 Serve 的 Web Shell。无持久会话、无权限确认能力或无安全工作区的执行环境不启用新的内置工具。暂不做后台常驻服务、跨设备迁移、视频剪辑时间线或自动拼接。

## 2. 配置与触发

在 [设置定义](../../packages/settings/src/config/settingsSchema.ts) 增加 `videoModel`，沿用 [辅助模型选择器](../../packages/serve/src/support/utils/aux-model-selector.ts) 的持久化及展示脱敏规则。首批在 `modelProviders` 的模型条目增加 `videoOnly: true` 和协议标识 `videoProtocol`，使用原有 `id`、`baseUrl`、`envKey`。示例为单个候选条目，域名仅为占位。

```json
{
  "id": "studio-alias",
  "baseUrl": "https://workspace.example.invalid/api/v1",
  "envKey": "VIDEO_API_KEY",
  "videoOnly": true,
  "videoProtocol": "dashscope-video"
}
```

- **模型声明**。在[模型注册表](../../packages/core/src/models/modelRegistry.ts)和配置合并中保留这两个字段。自配路由使用专用模型。`videoOnly` 用于模型列表隔离，`videoProtocol` 选择请求格式，二者缺一不可。沿用[生图能力判断](../../packages/core/src/models/image-generation-capability.ts)中专用模型即可生成的约定，省去额外能力开关。排除聊天、视觉理解和其他辅助模型入口。保持 `providerProtocol` 和 `wireApi` 的现有语义。
- **选中与生效**。`resolveVideoGenerationModel` 按 `authType:id\0baseUrl` 精确匹配，短 ID 仅允许唯一命中。校验配置中的 `baseUrl` 和 `envKey`，复用 `normalizeImageGenerationBaseUrl` 的 HTTPS 校验。仅提供 HTTP 的自托管部署需要先配置 HTTPS。缺配置、协议未知、路由歧义或缺密钥时提示配置，不自动选模型，不用付费请求探测连通性。检查工作区信任、安全模式、沙箱和工具策略。
- **热更新**。在 Serve 配置构造、[工作区设置](../../packages/cli/src/serve/routes/workspace-settings.ts)白名单和会话重载中传递 `videoModel`。`setVideoModel` 走与生图相同的权限检查、注册、`ensureTool()` 和 `setTools()` 刷新流程。清除选择时同步更新普通调用、延迟发现和 Code Mode。已提交任务保留原路由。
- **CLI 与 Web Shell**。在[模型命令](../../packages/cli/src/ui/commands/modelCommand.ts)中使用 `/model --video [model-id]`。保留[自配模型](../../packages/cli/src/serve/model-configuration.ts)的 `purpose: "video"`，Web Shell 在[工作区模型列表](../../packages/cli/src/serve/routes/workspace-models.ts)请求上加 `?scene=video` 合并订阅选项。用户选中后保存 `videoModel`。
- **触发**。两端用自然语言触发，无需 `/video`。未配置时引导选择，Web Shell 保留草稿与附件。首版复用现有附件入口，暂缓“生成视频”快捷按钮。咨询或分析请求不触发生成。

### Web Shell 模型设置

模型较多时，视频选择器和保存操作会被推到首屏之外。在 [ModelManagementSection](../../packages/web-shell/client/components/messages/ModelManagementSection.tsx) 中仅让表格行滚动，桌面端保持列标题可见。改变筛选条件时回到列表顶部。在 [SettingsMessage](../../packages/web-shell/client/components/messages/SettingsMessage.tsx) 中将语音转写、生图和视频生成放在一起。保留现有设置组件、作用域规则、选择器详情、行操作和高级设置。验证桌面和窄屏下的键盘焦点、筛选和编辑。本次布局调整不涉及供应商和持久化逻辑。

### 订阅视频模型

仅使用当前登录会话的 `/models/scenes` 目录中 `data.video` 的模型，保存为 `qwen-subscription:<id>`。缺省、空列表、退出登录或仅有视频理解能力时不展示订阅视频选项。有 `input_modalities` 时按声明检查素材类型，缺省时交由服务端判断。模型 ID 原样透传。

暂按订阅网关兼容 `dashscope-video` 设计，尚需服务端确认。申请上传凭证、创建、查询使用固定网关与 OAuth。对象存储上传和签名下载不发送订阅令牌。授权和后台任务绑定登录会话，持久化路由摘要，不写入凭证。切换账号或场景被移除时暂停远程访问。令牌刷新不改变登录会话。创建不自动重发。

每次打开或刷新选择器只构建一份候选列表，使用时重新校验选中的路由。可用操作和参数校验共用协议及已声明的输入类型。视频服务负责上传凭证请求的鉴权，上传器负责缓存与传输。

### 交互示例

| 步骤 | CLI                                                                                | Web Shell                                                                        |
| ---- | ---------------------------------------------------------------------------------- | -------------------------------------------------------------------------------- |
| 请求 | “从 `@start.png` 过渡到 `@end.png`，5 秒，保存生成视频的最后一帧。”                | 拖入两张图片，指定首尾帧并要求保留生成的尾帧。                                   |
| 批准 | 核对输入、模型、费用提示和两个预期文件，一次允许或拒绝。                           | 工具卡展示相同内容，可允许或拒绝。                                               |
| 等待 | 显示 `vid_a12`，用 `/tasks` 查看。                                                 | 消息卡和后台列表同步状态。两端都可以继续对话。                                   |
| 完成 | 显示 `generated-videos/vid_a12.mp4` 和 `generated-videos/vid_a12-last-frame.jpg`。 | 视频可播放和下载，尾帧可预览和下载。两端都可说“用刚生成的尾帧作为下一镜的首帧”。 |

## 3. 工具契约与素材

建议新增 `packages/core/src/tools/video-gen.ts`。用一个带判别字段的参数对象，模型只描述创作意图和素材用途。运行时按操作校验允许的字段，拒绝冲突及多余输入。示例中的路径是工作区相对路径。

```json
{
  "operation": "frames",
  "prompt": "Slow camera push toward the product.",
  "firstFrame": "assets/start.png",
  "lastFrame": "assets/end.png",
  "duration": 5,
  "aspect": "adaptive",
  "resolution": "720P",
  "returnLastFrame": true
}
```

| `operation` | 素材约束                                                            | DashScope 的 `reference_task_type` |
| ----------- | ------------------------------------------------------------------- | ---------------------------------- |
| `text`      | 必须有文字，无素材                                                  | `auto`                             |
| `frames`    | `firstFrame`、`lastFrame` 至少一张，各至多一张                      | `auto`                             |
| `reference` | 非空有序 `references`，图片、视频或音频，保留各类型编号             | `reference`                        |
| `edit`      | 一份 `sourceVideo` 和修改指令，可附加参考素材                       | `edit`                             |
| `extend`    | 一份 `sourceVideo`，用 `extendDirection` 指定方向，不混入图片或音频 | `extend`                           |

### 协议映射与生成参数

`video-generation-service.ts` 中的 `validateVideoParams` 只接收 `videoProtocol` 和请求参数。申请上传凭证和提交生成时均原样传递模型 ID 或别名。用户可以直接配置兼容部署。具体模型接受哪些参数组合由服务端判断。

| 协议              | 适配器可表达的请求                                                        |
| ----------------- | ------------------------------------------------------------------------- |
| `dashscope-video` | 五类操作均映射到异步 JSON 请求，保留帧角色、素材顺序和显式生成参数。      |
| `openai-videos`   | 使用 multipart 文生视频，可指定秒数和尺寸。未实现映射的参数在上传前拒绝。 |

授权前检查必填输入、角色冲突、文件安全和协议能否表达请求。禁止猜测角色、丢弃素材或自动降档。省略未指定的选项，保留显式 `false`。路由、素材或参数变化须重新确认。HTTP 400 和 422 提示检查模型、素材和参数。任务记录不保存原始错误响应。不自动重试创建或改用其他模型。

下表参考 [DashScope 请求示例](https://help.aliyun.com/zh/model-studio/happywan-video-generation-api-reference)。使用其他请求结构的接口需要单独适配。

| 工具字段                               | 映射与约束                                                                                                                                   |
| -------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| `prompt`、素材                         | 文生和编辑需要提示词。首尾帧与参考素材互斥。编辑和续写必须有源视频。检查文件归属和素材类型。单个本地文件上限为 200 MiB，参考列表最多 70 项。 |
| `duration`、`aspect`                   | 接受正整数秒。显式 `auto` 映射到 `-1`，宽高比映射到 `ratio`，含 `adaptive`。                                                                 |
| `extendDirection`                      | 将续写方向 `forward`、`backward` 或 `both` 写入提示词。返回范围和计费由服务决定。                                                            |
| `resolution`、`dynamicRange`、`format` | 独立传递分辨率、`dynamic_range`（`sdr` 或 `hdr`）和 `output_format`（`mp4` 或 `mov`）。省略格式时本地按 MP4 接收。                           |
| `sound`、`watermark`                   | 显式指定时映射到 `audio` 和 `watermark`。输出音轨开关与音频参考素材独立。                                                                    |
| `returnLastFrame`                      | 默认关闭。打开时设置 `return_last_frame=true`，额外交付生成视频的 JPEG 尾帧。`lastFrame` 只指定输入图片，不隐含输出请求。                    |

### 协议请求与结果

`baseUrl` 为带版本的服务根路径，保留部署前缀，只拼接一次相对路径。下文展示标准部署。未知协议不可提交。模型不能指定端点、密钥或任意请求字段。

**DashScope Video**。适配器把帧映射到 `first_frame`、`last_frame`，参考素材按类型映射到 `reference_image`、`reference_video`、`reference_audio`，编辑和续写的源视频放在第一个 `reference_video`。经用户授权后将本地素材上传至临时存储。携带 `X-DashScope-Async: enable`，通过 `POST /api/v1/services/aigc/video-generation/video-synthesis` 异步提交，读取 `output.task_id`。查询按 `output.task_status` 分流，仅在 `SUCCEEDED` 后读取 `output.video_url`，按请求读取 `output.last_frame_url`。

**OpenAI 兼容 Videos（`openai-videos`）**。以[兼容实现的接口文档](https://docs.vllm.ai/projects/vllm-omni/en/latest/serving/videos_api/)为例，向 `POST /v1/videos` 发送 multipart，按支持情况传 `model`、`prompt`、`seconds`、`size`。保存 `id`，用 `GET /v1/videos/{id}` 查询 `status`，完成后从 `GET /v1/videos/{id}/content` 读取 MP4。指定尺寸时，16:9 或 9:16 必须配合 480P、720P、1080P 或 4K，实际像素尺寸需部署端支持。基础路径只返回视频，拒绝未映射的尾帧输出等选项。只有模型明确把 `input_reference` 解释为首帧时才启用单首帧。尾帧、多参考、编辑和续写需要各自的映射。不能假定兼容聊天接口的服务也提供视频，或把不支持的操作降级为文生视频。

### 素材解析与授权

1. 在 [CLI 引用处理](../../packages/cli/src/ui/hooks/atCommandProcessor.ts) 和 Web Shell 附件归一化时保留原始文件引用。工具接受工作区相对路径或会话签发的附件句柄。前一轮产物按原会话的产物记录解析。仅有文字转述、缩略图或已失效句柄时要求重新选择。不要把视频字节放进模型参数。
2. 通过工作区读权限或 [会话附件目录](../../packages/cli/src/runtime/session-attachments-root.ts) 解析真实文件，验证归属、类型、大小和内容摘要。拒绝目录、越界链接和模型提供的任意远程 URL。Web Shell 当前 [内联附件](../../packages/web-shell/client/utils/imageIngestion.ts) 默认上限为 8 MiB。较大素材走受控工作区上传后引用；超出上传能力时提示先放入工作区。
3. 工具默认 `ask`。CLI 提示与 Web Shell 确认卡共用一次请求摘要，包含服务域名、模型、指令、素材角色和文件名、输出参数、可能收费及保存位置。绑定真实路由和文件摘要。拒绝后零上传、零提交；批准后从同一份已验证内容上传，内容或路由变化须重新确认。这里约束视频服务的外传，聊天附件原有发送策略仍独立生效。
4. 直接复用 [Omni 文件识别](../../packages/core/src/omni/recognition.ts)的 `sniffMediaType` 和 `hashFileSha256`。需要检查时长、尺寸、帧率或编码时，复用 [probeMediaMetadata](../../packages/core/src/omni/ffmpeg.ts)。无法验证必需限制时在上传前停止并说明原因。纯文本输入不依赖媒体探测。对需要按路径重新读文件的上传器，使用已确认内容的私有快照，结束后清理。只有已验证支持同源 `/api/v1/uploads` 和[临时文件](https://help.aliyun.com/zh/model-studio/get-temporary-file-url/)的 DashScope 路由才复用 [DashScopeUploader.uploadFile](../../packages/core/src/omni/upload.ts)，显式传视频端点、模型和密钥。使用 `oss://` 时带 `X-DashScope-OssResourceResolve: enable`。不能借用聊天模型的上传地址或凭证。兼容 Videos 当前只接受文本。本地素材校验依赖 `ffprobe`。

## 4. 任务生命周期

按 `workspace + sessionId` 创建和释放 `VideoTaskManager`。工具负责准备、授权和发起提交。协议函数统一为 `submitVideo`（含授权后的上传）、`getVideoTask` 和 `downloadVideoOutput`。前台是 `submitVideo` 的唯一调用方。仅前台提供创建回调，恢复与重试没有创建入口。远程 ID 落盘后，跟踪使用独立于前台轮次的会话取消信号。

```mermaid
sequenceDiagram
    participant UI as CLI / Web Shell
    participant T as video_gen
    participant J as VideoTaskManager
    participant P as Provider
    participant A as Session artifact store
    UI->>T: Approve resolved inputs
    T->>J: Persist intent
    T->>P: Upload and submit once
    P-->>T: remoteTaskId
    T->>J: Persist remoteTaskId and start tracking
    T-->>UI: taskId, queued
    loop While pending
        J->>P: getTask(remoteTaskId)
        P-->>J: status
    end
    loop Each requested output, video first
        J->>P: download(remoteTaskId, role)
        alt Valid file
            P-->>J: Media stream
            J->>J: Validate and commit new file
            J->>A: Upsert with original turn, tool call and role
            A-->>J: Durable receipt
        else Retrieval failed
            J->>J: Record failure for this role and continue
        end
    end
    J-->>UI: Report available paths and missing outputs
```

### 持久化与恢复

在 `Storage.getProjectDir()/video-tasks/<safeSessionId>/<taskId>.json` 原子保存单任务记录，限制为当前用户可读写。由会话、轮次和工具调用 ID 计算稳定的本地 ID。历史压缩后，服务端可能复用工具调用 ID。示例中的 ID 和摘要已缩写，远程 ID 仅用于查询。版本化字段示例如下。

```json
{
  "v": 1,
  "taskId": "vid_a12",
  "sessionId": "s1",
  "turnId": "p1",
  "toolCallId": "c1",
  "workspace": "/workspace/example",
  "routeKey": "r1",
  "selector": "openai:studio-alias",
  "operation": "frames",
  "remoteTaskId": "remote-42",
  "phase": "running",
  "createdAt": 1797840000000,
  "outputs": [
    {
      "role": "video",
      "workspacePath": "generated-videos/vid_a12.mp4",
      "state": "pending"
    },
    {
      "role": "lastFrame",
      "workspacePath": "generated-videos/vid_a12-last-frame.jpg",
      "state": "pending"
    }
  ]
}
```

`routeKey` 绑定协议、模型、端点和凭证引用。恢复远程查询和下载时重新解析原路由，配置缺失、目标变化或授权失效时暂停远程请求并提示。已保存文件的本地登记不依赖远程凭证。记录不含密钥、签名 URL、素材、原始响应或完整提示词。通知回执保存在任务上。

提交前固定 `outputs` 列表。每个任务都有 `video`，仅在 `returnLastFrame` 为真时增加 `lastFrame`。各角色分别保存状态、相对路径、摘要和下载尝试次数。远程任务过期后仍完成已保存文件的登记。终态通知每次会话最多尝试三次，重新打开会话后可补发。重试时间和脱敏错误记录在任务上。`getVideoTask` 返回的链接只存于内存。切换模型后仍按原记录恢复。

| 阶段                            | 正常推进及中断处理                                                                                                                                                                                              |
| ------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `submitting`                    | 按原始调用 ID 去重，写入意图失败则不发请求。创建请求禁用自动重试。拿到远程 ID 并持久化后，立即返回 `{taskId, phase: "queued"}`，此时没有文件或产物。                                                            |
| `submission_unknown`            | 请求超时或崩溃后只剩意图，无法推断是否收费。保留记录提示核对。若已知远程 ID 但落盘失败，向用户显示该 ID 。无供应商幂等保证时不能承诺恰好一次。禁止自动重提。                                                    |
| `queued / running`              | 每任务最多一个在途查询。DashScope 用 `GET /api/v1/tasks/{task_id}`，首次立即查询，之后每 15 秒一次。兼容 Videos 使用相应状态端点。网络失败、429 和 5xx 退避重试。关闭会话停止本地轮询，重开后按原重试时间继续。 |
| `downloading / download_failed` | 远程成功后先取视频，再取尾帧。独立处理各项，某项失败不阻塞另一项。链接缺失或过期时按原 ID 重查。自动重试耗尽后，CLI 用 `/tasks retry <taskId>`，Web Shell 用“重试下载”。只重试仍可取回的失败项。                |
| `publishing / completed`        | 每项落盘即登记，登记失败只重试登记。全部预期产物已登记才发送成功通知，并单独记录通知回执。部分成功时列出可用路径和缺失项。                                                                                      |
| `failed / unavailable`          | 明确失败和远程取消为终态。DashScope 任务 ID 和结果链接各有 24 小时有效期。`UNKNOWN` 表示不存在或未知，显示无法取回。兼容 Videos 按部署的保留策略处理。重新生成需要新的用户请求和授权。                          |

连续三次无法解析状态响应时暂停跟踪，保留远端 ID，重新打开会话可恢复查询。提交时因额度不足被拒或供应商明确返回失败时结束任务。查询状态时因额度不足被拒，远端结果仍未知，暂停跟踪。只显示安全的额度或余额提示，订阅返回重置时间时显示预计等待时间。普通限流仍按退避策略重试。重复调用返回当前状态和已登记文件的路径，仅活跃任务提示后续通知。对外显示 `partial`（部分完成）时保留每个文件原有的重试条件。

每项从 `pending` 到 `saved` 再到 `registered`。下载失败记为 `download_failed`，确认无法取回记为 `unavailable`。优先推进其余可执行项，重试退避期间不阻塞它们。若一项已登记而另一项重试耗尽或已失效，界面显示“部分交付”，保留可用文件。仅登记尾帧时明确提示视频未交付。没有可继续的步骤时停止轮询。无需新增子任务或单独的尾帧任务接口。

- 原会话完成恢复、产物仓库和通知消费者就绪后启动扫描。用项目目录内跨进程任务锁保护读改写，锁内重读并校验工作区、会话和当前所有者，失去所有权后中止回调。按同一 `sessionId + toolCallId` 串行预留，重放返回原任务。切换会话、清屏或关闭窗口不代表远端取消。分叉不继承运行中任务，删除会话时清理任务记录并保留已交付文件。视频和尾帧的下载上限分别为 1 GiB 和 32 MiB。
- DashScope 签名链接优先复用 [downloadMediaUrl](../../packages/core/src/omni/download.ts)，传入输出目录下经边界检查的任务私有临时目录和字节上限。保留公网 HTTPS、同源重定向、代理和 Bun 限制。无法安全下载时提示限制并保留任务。兼容 Videos 的鉴权内容请求使用原路由，只向原服务发送密钥，禁止跨域转发。两条路径均限制字节数和时长，按角色校验实际视频容器或 JPEG 内容，失败清理临时文件。
- 流式写入该临时目录中的随机文件，验证后记录摘要，再以禁止覆盖的方式原子发布。若发布后崩溃，校验已有文件摘要后继续。碰到无关同名文件则分配新路径并先保存记录。禁止覆盖原素材或跟随越界链接。

Core 在任务快照中提供 `active` 和 `canRetry`。保留 `paused` 和 `submission_unknown` 与生成失败的区别。工具已直接报告的错误不重复通知。提交中断且结果未知时，恢复后通知一次。登记连续失败三次后暂停并显示本地路径。重新打开会话后用已保存的文件重试登记。

## 5. 异步交付与两端接入

### 先登记，再通知

生图在返回前已写入文件。视频提交时只有任务 ID，原 `ToolResult.artifacts` 无法事后更新。宿主为每项产物调用 `publishVideoArtifact`，传入相对路径、MIME 类型、大小、原 `sessionId`、`turnId` 和 `toolCallId`，元数据记录 `taskId` 和 `role`。产物仓库使用文件名作为标题，设置 `storage: "workspace"`，并按角色确定类型。视频用 `kind: "video"`（`video/mp4` 或 `video/quicktime`），尾帧用 `kind: "image"`（`image/jpeg`）。每项独立取得回执，归属原轮次。Core 不导入 CLI 或桥接包。

- 独立 CLI 在宿主侧复用 [SessionArtifactStore](../../packages/acp-bridge/src/session/sessionArtifacts.ts)，先恢复已有日志，再由 [ChatRecordingService](../../packages/core/src/services/chatRecordingService.ts) 的事件和快照写入方法持久化。每个会话只有一个写入方。禁止另起空仓库覆盖已有快照。
- Serve 使用现有桥接仓库。建议在 [BridgeClient.extMethod](../../packages/acp-bridge/src/bridgeClient.ts) 增加内部请求 `_qwencode/publish_video_artifact`，校验会话归属及工作区，显式传原轮次，执行严格 `upsertMany`，沿用 `artifact_changed` 发布。只在可恢复记录持久化后返回产物 ID。桥接层回调子进程写日志，必须在原工具返回后、会话写锁之外执行，测试双向请求无死锁。旧桥未声明能力时禁用该路径。
- 回执丢失时先按会话、规范路径、任务 ID 和产物角色核对，命中则复用，不重复登记或恢复用户已移除的产物。CLI 接入 [通知队列](../../packages/cli/src/ui/hooks/use-llm-stream.ts)，ACP 扩展 [Session.enqueueBackgroundNotification](../../packages/cli/src/acp-integration/session/Session.ts)。两端按任务与事件去重并持久化，重开时核对已有通知。同一任务的部分交付与最终成功使用不同事件键。全部预期文件登记后只发一条成功通知，携带按角色标注的可引用路径，用户无需等待模型再次回复才看到文件。

扩展 [通知类型](../../packages/core/src/agents/background-notification-queue.ts) 与两端的通知消费者，新增 `kind: "video"`。现有 ACP 接收逻辑按 `taskId` 去重，首次通知的投递键为 `<taskId>:<event>`。每次手动重试下载时递增并保存 `downloadRound`，使用 `<taskId>:<event>:<downloadRound>`。自动重试和会话恢复沿用同一个投递键。通知排队受限或模型回复失败时，文件和任务结果仍可从快照查看。

### 任务查询和重试

- 在 [CLI 任务命令](../../packages/cli/src/ui/commands/tasksCommand.ts) 和后台对话框加入视频行。只有存在 `download_failed` 项才提供重试。运行中显示状态和耗时，按角色展示可用路径及失败原因。没有远端取消协议时不展示“停止生成”。
- 完成通知中每个已登记文件单独一行，用反引号标出准确的工作区相对路径。交互式 CLI 通过 `/artifacts` 查找同一工作区各会话已登记的视频。验证文件后才交给本地桌面的默认播放器打开。任务完成时不会自动播放。PNG 预览工具在查找文件前就拒绝视频路径。
- 在 [任务快照](../../packages/cli/src/acp-integration/session/tasksSnapshot.ts)、[桥接类型](../../packages/acp-bridge/src/status.ts) 和 [SDK 类型](../../packages/sdk-typescript/src/daemon/types.ts) 增加可选的 `videoTasks`，避免旧客户端把未知类型当成可取消的进程。沿用 `GET /session/:id/tasks` 与 `_qwen/session/tasks`，只返回本地 ID、原调用 ID、阶段、起始时间、操作、可重试标记、脱敏错误和 `outputs` 中的角色、状态及已保存路径。任务或任一产物状态变化都要更新 ETag。只有活动任务计入后台状态，不占用前台输入。
- 新增 `POST /session/:id/tasks/:taskId/retry-download` 及 `_qwen/session/tasks/retry_download`，通过 SDK、[HTTP](../../packages/cli/src/serve/routes/session.ts)、[ACP](../../packages/cli/src/serve/acp-http/dispatch.ts) 和桥接层路由到原会话。仅接受当前受信工作区的活跃会话所有者。未知任务、无权限、旧宿主或错误阶段均拒绝，不能回退主工作区。仍只传任务 ID，由服务端选择下载失败项，绝不接受新的下载地址。并发重试合并。
- Web Shell 在 [useBackgroundTasks](../../packages/web-shell/client/hooks/useBackgroundTasks.ts) 合并展示和轮询判断，包括只有视频任务的情况。按原调用 ID 更新工具卡，客户端根据起始时间显示耗时。首次提交、重连、单项登记和终态刷新快照与产物列表。旧服务缺少字段时按空列表处理。

### 播放与大文件

[ArtifactPanel](../../packages/web-shell/client/components/artifacts/ArtifactPanel.tsx) 在仅下载分支前处理 MP4 和 MOV，JPEG 尾帧走已有图片预览。小文件复用授权的分块读取，按需创建 Blob URL，切换会话、版本或卸载时取消读取并释放。使用原生控件，禁用自动播放。解码失败保留下载。现有工作区 Blob 默认上限为 100 MiB，不提高全局上限。

超过上限时，先用宿主的大文件保存能力或基于授权分块读取的流式写盘。浏览器不支持时给出工作区路径和明确限制。要让独立浏览器也能播放和下载超限视频，需单独验证支持鉴权与 Range 的媒体通道。当前 `/session/:id/artifacts/:artifactId/content` 只服务 HTML 快照，禁止直接复用或把供应商签名 URL 交给浏览器。超限场景在该通道通过验收前属于已知缺口。

首版不新增媒体服务。若后续需要 Range 播放，按会话和产物 ID 读取已登记版本，每次验证所有者、工作区和规范路径。禁止把访问令牌放进 URL。

## 6. 最小实现与验收

先验证跨轮创作。把上一轮 `image_gen` 的产物作为首帧，并要求返回生成的尾帧。用户批准后，工具在保存远程 ID 后立即返回本地任务 ID。继续对话并重启，确认原会话能拿到 MP4 和 JPEG，再用 JPEG 作为下一镜的首帧。用同一流程覆盖其余操作。以下是实现顺序，PR 数量按实际改动决定。

1. **复用生图入口**。先锁定现有生图行为，再接模型选择、动态注册、权限摘要和素材解析。用注入的模拟服务验证提交回执。
2. **补齐异步交付**。接两个协议，共享任务生命周期并按产物记录交付进度。先在 CLI 跑通提交、查询、下载、恢复、登记、通知和重试。
3. **接通 Serve 和 Web Shell**。在现有模型列表、设置写入、工具卡、任务快照和产物面板上扩展。视频相关的新增跨端请求只有宿主内部的产物登记回执和显式下载重试。列表、进度和普通文件读取走原接口。客户端缺少必需能力时隐藏入口。

首版保留两端操作和失败恢复。暂缓快捷按钮和超大文件 Range 播放。

| 验证           | 通过条件                                                                                                                                                                                                                                |
| -------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 生图回归       | 自配 DashScope、MiniMax 和订阅生图的选路、权限、提醒、PNG 写入和同步产物保持不变。切换、清空 `videoModel` 不影响 `imageModel`，反向同样验证。                                                                                           |
| 路由和意图     | 同名不同端点不串用。切换聊天模型不改视频选择。配置后同一会话的后续请求能发现工具。咨询、分析、点名外部工具时内置提交数为 0。                                                                                                            |
| 双协议         | 模拟 DashScope 异步 JSON 与兼容 Videos 的 multipart，检查地址前缀、鉴权、状态、签名链接与鉴权下载。代理受限、跨域重定向和超限时安全停止。未知协议、歧义路由和缺密钥均不提交。                                                           |
| 两端输入矩阵   | 用支持全部操作的模型覆盖文本、仅首帧、仅尾帧、首尾帧、多模态参考、编辑、续写。兼容实现按声明验证子集和拒绝路径。断言请求体的素材角色与次序，验证上一轮产物可复用。拒绝授权、文件被替换或协议无法表达的参数均为 0 次素材上传、0 次创建。 |
| 协议和参数     | 用自定义别名覆盖全部操作。验证上传和提交时完整传递模型 ID，覆盖同名跨协议、自动时长、显式关闭选项、4K、HDR、MOV 和长片段。服务端拒绝后创建请求总数为一次。                                                                              |
| 多产物         | 不要求尾帧时只交付视频。要求时验证 MP4 或 MOV 和 JPEG 分别归属原调用，并可继续引用。模拟尾帧链接缺失、下载失败、登记时重启及视频取回失败。已登记项不重复下载或登记，部分交付可见，重试只补失败项。                                      |
| 故障注入       | 模拟创建响应丢失、保存远程 ID 后退出、轮询断网、链接过期、磁盘满、登记成功丢回执、通知后崩溃。每次获准调用最多创建 1 次。恢复成功后每个预期角色各有 1 份文件和 1 个产物，整个任务只有 1 条成功通知。未知提交只提示核对。                |
| 生命周期与隔离 | 在另一轮对话、切换工作区、双客户端重连、分叉、只剩视频任务和旧 SDK 下测试。原会话独占查询和交付，重试不跨会话，无重复扣费请求、无凭证泄漏。                                                                                             |
| 交付           | CLI 路径可读，Web Shell 可播放并下载受支持的 MP4 和 MOV，尾帧可预览和下载。验证解码失败、超过 100 MiB、浏览器刷新、文件已删及下载重试。切换会话后旧播放器不得展示新会话的文件。                                                         |

本地 CLI 使用隔离的 HTTPS 模拟服务验证了授权、交付、重启恢复和手动重试。真实供应商、计费和浏览器端到端验证待完成。
