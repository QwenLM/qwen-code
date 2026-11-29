# Managed DingTalk 真实租户卡片 smoke

[English](2026-11-29-managed-dingtalk-card-smoke.md) | [简体中文](2026-11-29-managed-dingtalk-card-smoke.zh-CN.md)

## 问题与范围

[H5e 卡片切片](2026-11-18-managed-channel-card-surfaces.zh-CN.md) 已交付 Managed DingTalk 单聊卡片。回环控制面和 CONNECT 代理的证据留下了一个待现场验证的问题：运营发布的模板能否通过生产 Stream 和卡片 API 接收并渲染两个快照？维护者在 [#17813](https://github.com/QwenLM/qwen-code/issues/17813#issuecomment-7016439205) 将它列为 [#17716](https://github.com/QwenLM/qwen-code/issues/17716) 的第一个后续切片。

本切片提供按需运行的模型夹具和操作手册，使用现有 managed 适配器、Hosted Harness 和 Java 控制面。其他提供方、公开契约扩展、流式卡片和群准入分别推进。真实运行需要操作员和测试租户。

## 设计

在隔离的 Managed Agent 部署中使用专用 Stream 模式应用机器人、运营发布的单聊卡片模板、一个白名单测试发送人及新渠道 ID。模板应有可识别的标题，Markdown 组件绑定 `content`。适配器在控制面主机上运行，连接独立的回环监听端口（`QWEN_MANAGED_AGENT_CHANNELS_ENABLED=true`、`QWEN_MANAGED_AGENT_INTERNAL_SERVER_ADDRESS=127.0.0.1`，并将 `QWEN_MANAGED_AGENT_INTERNAL_SERVER_PORT` 设为不同于公共端口的非零值）。Workspace 必须处于活跃状态，渠道 actor 必须能创建其 Workspace Session。通过公共监听端口，使用部署的常规租户和 actor 身份认证以及 Workspace 读权限读取证据。

复用集成测试的 OpenAI 模拟服务，在回环地址启动兼容模型夹具，专用 Harness 使用虚拟 key。发起模型请求的进程须与夹具共用网络命名空间。每次使用全新的 ASCII 运行 ID。夹具在最后一条用户消息的字符串或文本 part 中要求恰好一个匹配的 `<channel-message>` 信封，并校验完全一致的单聊标记、预期渠道 ID 和 `dingtalk:` 事件。允许同一事件的模型请求重试。其他提示返回模型错误。匹配的事件 ID 只记录一次，供本地关联。渠道流量经过部署的 managed 服务和真实钉钉 API。

创建标记后接一行 350 个 UTF-8 三字节的 BMP 字符 `卡`。下一段以编辑标记开头，在同一行再接 16,100 个 `卡`。正文超过 49,152 UTF-8 字节，第一段落结束位置越过规划器的 1 KiB 换行下限，完整回复仍低于适配器的 20,000 UTF-16 单元卡片上限。第二个标记靠近渲染内容的开头。预检对完整回复调用 `planChannelSegments`，确认恰好两段、每个标记仅在对应分段且可无损拼接。提供方或模板的实际容量由真实租户验证。

## 验收与证据

确认新渠道的路由和投递历史为空。在机器人单聊中只发送一次运行标记。用夹具记录的平台事件 ID 在 `GET /v1/agent-channels` 找到唯一准入路由，按 `<input_id>:reply` 得到原始投递 ID。按该 ID 获取投递，校验渠道 ID 和 `delivered` 状态，并确认序号 0 和 1 对应恰好两个不同的分段 ID。两个分段的 `provider_receipt` 必须等于该投递的确定性 `qwen-managed-` 跟踪 ID。

在钉钉会话中确认一张原生卡片显示预期模板标题、两个标记且没有文本尾段。如果更新快到无法分别观察，最终卡片和与它对应的两条回执可共同作为证据。记录实际看到的快照。缺少卡片证据时，真实租户结果保持待验证。单段回复、文本回退或无关投递无法通过验收。

记录源码版本、测试租户别名、模板别名和版本、入站标记和时间、投递状态、分段序号及脱敏钉钉证据。凭据通过本地环境变量注入。分享证据前脱敏租户、应用、用户、提供方标识及其他私密数据。夹具不打印或落盘请求正文和请求头。运行结束后停止夹具和适配器。

## 操作手册

### 准备专用部署

使用源码 checkout 及配套的 CLI bundle、Java 控制面和 Hosted Harness。用 `corepack pnpm install --frozen-lockfile` 和 `npm run bundle` 构建 checkout。参考 [Tier 2 参考部署](../users/managed-agent-reference-deployment.zh-CN.md#第-2-档local-process-工具)，配置 Session Store、Runtime Broker，并注册测试 Workspace。Harness Broker URL 和 Session Store base URL 都应指向独立内部监听端口。该端口绑定回环地址并保持私有。`SMOKE_ACTOR` 使用测试 Workspace 的 `OPERATOR` 或 `OWNER`。公共请求使用有 Workspace 读权限的身份。

在测试钉钉租户中配置并发布专用 Stream 模式应用机器人，并将测试发送人加入可见范围。为应用开通创建、投放和更新互动卡片的权限。为该应用发布卡片模板并记录版本。运行前停止使用同一应用凭据的其他客户端。参见[钉钉机器人配置](../users/features/channels/dingtalk.md#creating-a-bot)和[钉钉卡片模板指南](https://open.dingtalk.com/document/development/ai-card-template)。

### 启动夹具和适配器

从 checkout 根目录执行命令，使用 Node.js 22 或以上版本、Bash、curl 和 jq。将 `SMOKE_RUN_ID` 设为新的 8 到 32 位小写字母数字串，将夹具打印的渠道 ID 用作 `SMOKE_CHANNEL_ID`。预检不会打开端口。在独立终端保持第二条命令运行。

```bash
node --import tsx integration-tests/helpers/managed-dingtalk-card-smoke.ts "$SMOKE_RUN_ID" --check
node --import tsx integration-tests/helpers/managed-dingtalk-card-smoke.ts "$SMOKE_RUN_ID"
```

将夹具打印的、以 `/v1` 结尾的 `baseUrl` 设为专用 Hosted Harness 的 `OPENAI_BASE_URL`。选择 OpenAI 认证及 `h5e-smoke` 模型，设置 `OPENAI_MODEL=h5e-smoke` 和 `OPENAI_API_KEY=h5e-smoke`。如有该模型的显式 `modelProviders.openai` 配置，也将其指向同一夹具 URL。按部署配置启动 Harness 和控制面。夹具与 Harness 使用同一个网络命名空间。

创建私有、专用的 `SMOKE_ADAPTER_HOME` 并将以下配置写入其 `settings.json`。用测试发送人的钉钉 `senderStaffId` 替换 `TEST_SENDER_ID`。如果 Stream 事件未提供员工 ID，则使用 `senderId`。在适配器终端导出配置引用的三个变量。

```json
{
  "channels": {
    "dingtalk-card-smoke": {
      "type": "dingtalk",
      "clientId": "$DINGTALK_CLIENT_ID",
      "clientSecret": "$DINGTALK_CLIENT_SECRET",
      "cardTemplateId": "$DINGTALK_CARD_TEMPLATE_ID",
      "privatePolicy": "allowlist",
      "allowedUsers": ["TEST_SENDER_ID"]
    }
  }
}
```

将 `SMOKE_INTERNAL_URL` 设为专用内部监听端口的 origin，`SMOKE_TENANT` 设为测试租户，`SMOKE_WORKSPACE_ID` 设为已注册的 Workspace ID，`SMOKE_ADAPTER_CWD` 设为用于适配器解析配置的空本地目录。以前台方式启动适配器。

```bash
QWEN_HOME="$SMOKE_ADAPTER_HOME" QWEN_RUNTIME_DIR="$SMOKE_ADAPTER_HOME/runtime" \
  node dist/cli.js channel managed-dingtalk dingtalk-card-smoke \
  --control-plane "$SMOKE_INTERNAL_URL" --tenant "$SMOKE_TENANT" \
  --actor "$SMOKE_ACTOR" --workspace "$SMOKE_WORKSPACE_ID" \
  --channel-id "$SMOKE_CHANNEL_ID" --cwd "$SMOKE_ADAPTER_CWD"
```

### 关联 Stream 事件和两条卡片回执

将 `SMOKE_PUBLIC_URL` 设为公共监听端口的 origin。curl 示例适用于回环 open 模式测试部署。将 `SMOKE_PUBLIC_CURL_CONFIG` 设为包含 `header = "X-Qwen-Actor-Id: TEST_ACTOR_ID"` 的私有文件，请求头使用 `QWEN_MANAGED_AGENT_TRUSTED_ACTOR_HEADER` 配置的名称，值使用有 Workspace 读权限的 actor ID。对于 signed 部署，用部署的认证客户端实现 `smoke_get` 并为每个确切请求签名。确认刚连接的渠道没有路由和投递。列表查询假设专用渠道出现在第一页。如果测试租户有更多渠道，使用 `next_cursor` 翻页。

```bash
set -o pipefail

smoke_get() {
  curl --disable --fail --silent --show-error --max-time 5 \
    --config "$SMOKE_PUBLIC_CURL_CONFIG" \
    --header "X-Qwen-Tenant-Id: $SMOKE_TENANT" "$SMOKE_PUBLIC_URL$1"
}

smoke_get '/v1/agent-channels?limit=100' |
  jq -e --arg channel "$SMOKE_CHANNEL_ID" '
    [.data[] | select(.id == $channel)] as $channels |
    ($channels | length) == 1 and
    $channels[0].platform == "dingtalk" and
    $channels[0].state == "connected" and
    $channels[0].routes == []
  ' &&
  smoke_get "/v1/agent-channels/$SMOKE_CHANNEL_ID/deliveries?limit=2" |
    jq -e '.data == []'
```

在机器人单聊中将夹具打印的 `dmText` 原样发送一次。夹具打印 `platformEventId` 后，将它设为 `SMOKE_EVENT_ID`。从发送单聊起按短间隔查询，最多等待三分钟。第一段命令成功时会设置 `SMOKE_DELIVERY_ID`。成功后再执行第二段。投递尚未出现时的 HTTP 404 和中间状态（`planned`、`sending`、`partial`）可在窗口内重查。投递校验先打印状态，再检查回执。遇到其他 HTTP 错误、`unknown`、`rejected`、`cancelled`、`delivered` 后回执不符或超时时停止。再次测试使用新的运行 ID 和渠道。投递结果不确定时避免重发。

```bash
SMOKE_DELIVERY_ID=$(
  smoke_get '/v1/agent-channels?limit=100' |
    jq -er --arg channel "$SMOKE_CHANNEL_ID" --arg event "$SMOKE_EVENT_ID" '
      .data[] | select(.id == $channel and .platform == "dingtalk") |
      .routes | select(length == 1) | .[0] |
      select(.state == "admitted" and .platform_event_id == $event) |
      .input_id | strings | select(length > 0) | . + ":reply"
    '
)
```

```bash
SMOKE_DELIVERY_PATH=$(jq -nr --arg id "$SMOKE_DELIVERY_ID" '$id | @uri')
SMOKE_TRACK_ID=$(
  node --import tsx --input-type=module -e '
    import { managedCardOutTrackId } from "./packages/channels/dingtalk/src/managed-dingtalk-adapter.ts";
    console.log(managedCardOutTrackId(process.argv[1]));
  ' "$SMOKE_DELIVERY_ID"
)
SMOKE_DELIVERY_JSON=$(
  smoke_get "/v1/agent-channels/$SMOKE_CHANNEL_ID/deliveries/$SMOKE_DELIVERY_PATH"
) &&
  jq -r '.state' <<<"$SMOKE_DELIVERY_JSON" &&
  jq -e --arg channel "$SMOKE_CHANNEL_ID" --arg id "$SMOKE_DELIVERY_ID" \
    --arg track "$SMOKE_TRACK_ID" '
    select(.object == "agent.channel.delivery" and .channel_id == $channel and
           .id == $id and .state == "delivered") |
    select([.segments[].ordinal] == [0, 1]) |
    select([.segments[].segment_id] == [($id + ":0"), ($id + ":1")]) |
    select([.segments[].provider_receipt] == [$track, $track]) |
    {state, ordinals: [.segments[].ordinal]}
  ' <<<"$SMOKE_DELIVERY_JSON"
```

打开真实钉钉单聊，确认只有一张新增卡片显示已发布的模板标题和两个标记，且没有单独发送的文本尾段。需要时展开卡片。保存一份脱敏截图或录屏，显示两个标记在这张卡片中。已有终态投递但缺少对应卡片证据时，真实租户 smoke 仍待验证。

### 记录与清理

记录日期、源码版本、CLI 和部署版本、租户与模板别名、模板版本、运行标记、已准入的 Stream 事件、投递状态、两个序号、相同回执标识及钉钉客户端可见内容。私有 ID 使用一致的别名。按 Ctrl-C 停止适配器并等待断开，再停止夹具及本次启动的其他服务。清理私有临时状态前确认这些进程已退出。
