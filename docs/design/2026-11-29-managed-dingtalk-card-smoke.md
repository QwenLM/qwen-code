# Managed DingTalk live-tenant card smoke

[English](2026-11-29-managed-dingtalk-card-smoke.md) | [简体中文](2026-11-29-managed-dingtalk-card-smoke.zh-CN.md)

## Problem and scope

The [H5e card slice](2026-11-18-managed-channel-card-surfaces.md) shipped managed DingTalk cards for private chats. Its loopback control plane and CONNECT proxy evidence leave one provider question open: can an operator's published template receive and render both snapshots through the production Stream and card APIs? The maintainer set this as the first slice in [#17813](https://github.com/QwenLM/qwen-code/issues/17813#issuecomment-7016439205), under [#17716](https://github.com/QwenLM/qwen-code/issues/17716).

This slice provides an opt-in model fixture and operator runbook. It exercises the existing managed adapter, Hosted Harness and Java control plane. Other providers, public contract extensions, streaming and group admission are separate slices. A live tenant run requires an operator and a test tenant.

## Design

Use a dedicated Stream-mode application bot, an operator-published private-chat card template with a recognizable title and a Markdown component bound to `content`, one allowlisted test sender, and a fresh channel ID on an isolated Managed Agent deployment. The adapter runs on the control-plane host against a separate loopback listener (`QWEN_MANAGED_AGENT_CHANNELS_ENABLED=true`, `QWEN_MANAGED_AGENT_INTERNAL_SERVER_ADDRESS=127.0.0.1`, a nonzero `QWEN_MANAGED_AGENT_INTERNAL_SERVER_PORT` distinct from the public port). The Workspace must be active. The channel actor must be able to create its Workspace Sessions. Read evidence from the public listener with the deployment's normal tenant and actor authentication and Workspace read access.

Run an OpenAI-compatible fixture on loopback, using the integration tests' fake OpenAI server and a dummy key in the dedicated Harness. The model caller must share the fixture's network namespace. For a fresh ASCII run ID, require exactly one matching `<channel-message>` envelope in the last user message's string or text parts. Match the exact DM marker, expected channel ID and a `dingtalk:` event. Allow model retries for that event. Return a model error for other prompts and log the matched event ID once for local correlation. All channel traffic uses the installed managed services and real DingTalk APIs.

Put the create marker before a line of 350 three-byte BMP characters `卡`. Start the next paragraph with the edit marker followed by 16,100 more copies of `卡` on one line. The reply exceeds the 49,152 UTF-8-byte limit, the first paragraph ends beyond the planner's 1 KiB line-break floor, and the full reply stays under the adapter's 20,000 UTF-16-unit card bound. The second marker appears near the start of the rendered content. A preflight calls `planChannelSegments` on the exact reply and verifies two segments, exclusive marker placement and lossless concatenation. Real provider or template limits are measured by the tenant run.

## Acceptance and evidence

Confirm the fresh channel starts with an empty route and delivery history. Send the run marker once in the bot's private chat. Match its logged platform event ID to the unique admitted route in `GET /v1/agent-channels`, then derive the original delivery ID as `<input_id>:reply`. Fetch that delivery by ID, check the channel ID and `delivered` state, and verify exactly two distinct segment IDs for ordinals 0 and 1. Both per-segment `provider_receipt` values must equal the delivery's deterministic `qwen-managed-` track ID.

Inspect the DingTalk conversation for a single native card with the expected template title, both markers and no text tail. If the update is too fast to observe separately, the final card and two correlated receipts provide joint evidence. Record which snapshots were actually seen. Missing card evidence leaves the live result pending. A one-segment reply, text fallback or an unrelated delivery cannot satisfy the check.

Record the source revision, test tenant alias, template alias and version, inbound marker and time, delivery state, ordinals, and redacted DingTalk evidence. Keep credentials in local environment variables. Before sharing evidence, redact tenant, app, user and provider identifiers and any other private data. The fixture does not print or write request bodies or headers to disk. Stop the fixture and the adapter after the run.

## Runbook

### Prepare a dedicated deployment

Use a source checkout and the matching CLI bundle, Java control plane and Hosted Harness. Build the checkout with `corepack pnpm install --frozen-lockfile` and `npm run bundle`. Follow the [Tier 2 reference deployment](../users/managed-agent-reference-deployment.md#tier-2-local-process-tools) with a configured Session Store, Runtime Broker and registered test Workspace. Point both the Harness Broker URL and the Session Store base URL at the separate internal listener. Keep it private and bind it to loopback. Use an `OPERATOR` or `OWNER` of the test Workspace for `SMOKE_ACTOR` and a readable Workspace principal for public requests.

In the test DingTalk tenant, configure and publish a dedicated application bot in Stream mode with the test sender in its visibility range. Give the app permission to create, deliver and update interactive cards. Publish the card template for the app and record its version. Stop any other client using the same app credential before the run. See [DingTalk bot setup](../users/features/channels/dingtalk.md#creating-a-bot) and the [DingTalk card template guide](https://open.dingtalk.com/document/development/ai-card-template).

### Start the fixture and adapter

Run the commands from the checkout root with Node.js 22 or later, Bash, curl and jq. Set `SMOKE_RUN_ID` to a fresh 8–32 character lowercase alphanumeric token and use the fixture's printed channel ID as `SMOKE_CHANNEL_ID`. The preflight exits without opening a socket. Keep the second command running in its own terminal.

```bash
node --import tsx integration-tests/helpers/managed-dingtalk-card-smoke.ts "$SMOKE_RUN_ID" --check
node --import tsx integration-tests/helpers/managed-dingtalk-card-smoke.ts "$SMOKE_RUN_ID"
```

Use the printed `baseUrl` ending in `/v1` as `OPENAI_BASE_URL` on the dedicated Hosted Harness. Select OpenAI auth and model `h5e-smoke`, set `OPENAI_MODEL=h5e-smoke` and `OPENAI_API_KEY=h5e-smoke`, and point any explicit `modelProviders.openai` entry for that model to the same fixture URL. Start the Harness and control plane using their normal deployment configuration. Keep the fixture and Harness on the same network namespace.

Create a private, dedicated `SMOKE_ADAPTER_HOME` directory and put the following in its `settings.json`. Replace `TEST_SENDER_ID` with the test user's DingTalk `senderStaffId`, or `senderId` if the Stream event has no staff ID. Export the three referenced variables in the adapter terminal.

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

Set `SMOKE_INTERNAL_URL` to the dedicated internal origin, `SMOKE_TENANT` to the test tenant, `SMOKE_WORKSPACE_ID` to the registered Workspace ID and `SMOKE_ADAPTER_CWD` to an empty local directory used for adapter configuration resolution. Launch the adapter in the foreground.

```bash
QWEN_HOME="$SMOKE_ADAPTER_HOME" QWEN_RUNTIME_DIR="$SMOKE_ADAPTER_HOME/runtime" \
  node dist/cli.js channel managed-dingtalk dingtalk-card-smoke \
  --control-plane "$SMOKE_INTERNAL_URL" --tenant "$SMOKE_TENANT" \
  --actor "$SMOKE_ACTOR" --workspace "$SMOKE_WORKSPACE_ID" \
  --channel-id "$SMOKE_CHANNEL_ID" --cwd "$SMOKE_ADAPTER_CWD"
```

### Correlate the Stream event and both card receipts

Set `SMOKE_PUBLIC_URL` to the public listener origin. The curl example assumes a loopback open-mode test deployment. Set `SMOKE_PUBLIC_CURL_CONFIG` to a private file containing `header = "X-Qwen-Actor-Id: TEST_ACTOR_ID"`, using the name configured in `QWEN_MANAGED_AGENT_TRUSTED_ACTOR_HEADER` and a Workspace reader's actor ID. For signed deployments, implement `smoke_get` with the deployment's authenticated client that signs each exact request. Confirm the newly connected channel has no routes or deliveries. The list query assumes the dedicated channel appears on the first page. Follow `next_cursor` if the test tenant has more channels.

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

Send the fixture's printed `dmText` exactly once in the bot's private chat. When the fixture prints `platformEventId`, set `SMOKE_EVENT_ID` to that value. Poll the read commands at short intervals for up to three minutes from sending the DM. The first command sets `SMOKE_DELIVERY_ID` on success. Wait for it to succeed before running the second. HTTP 404 while the delivery appears and intermediate states (`planned`, `sending`, `partial`) can be retried within that window. The delivery check prints the state before evaluating the receipts. Stop on another HTTP error, `unknown`, `rejected`, `cancelled`, receipt mismatch after `delivered`, or timeout. For another attempt use a new run ID and a fresh channel. Avoid resending a delivery with an uncertain outcome.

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

View the real DingTalk DM. Confirm that exactly one new card with the published template title displays both markers and there is no separate text tail. Expand the card if needed. Capture a redacted screenshot or recording showing the two markers on that card. A terminal delivery with no corresponding card evidence leaves the live smoke unverified.

### Record and clean up

Summarize the date, source revision, CLI and deployment versions, tenant and template aliases, template version, run marker, admitted Stream event, delivery state, two ordinals, shared receipt identity and what was visible in the DingTalk client. Use consistent aliases for private IDs. Stop the adapter with Ctrl-C and let it disconnect, then stop the fixture and any other services started for the run. Confirm their processes have exited before clearing private scratch state.
