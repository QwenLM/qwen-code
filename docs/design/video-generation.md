# Built-in video generation in Qwen Code

[English](video-generation.md) | [简体中文](video-generation.zh-CN.md)

**Local implementation · [#21691](https://github.com/QwenLM/qwen-code/issues/21691) · baseline `05466f8819`**. The built-in approach and initial provider are pending maintainer review. No dependency on or changes to `packages/harness`.

## 1. Decision and scope

Add one `video_gen` tool. Core submits and tracks jobs. CLI and Web Shell share five operations, a single approval per submission and one job record. A user can ask “Animate the last image for five seconds,” keep editing, then ask “Put that clip on the homepage.” Success means the second request resolves to the saved file in the original session, even after a restart.

[The CLI plugin proposal #4009](https://github.com/QwenLM/qwen-code/issues/4009) offers a quick path to provider commands. A CLI process can exit as soon as it returns a remote ID. Its exit code cannot establish delivery. The built-in tool can continue tracking delivery independently. Honor explicit requests for an external CLI, skill or MCP server and let it track its jobs. Keep those paths available without a video model. Never switch paid services automatically.

### Minimum changes relative to `image_gen`

The [image service](../../packages/core/src/services/image-generation-service.ts) uses the `image` scene and [subscription gateway](../../packages/core/src/qwen/subscription-request.ts). Reuse its discovery and authentication pattern for `video`. Keep user-configured routes independent.

| Area                    | Existing implementation                                                                                                                                                                                           | Video changes                                                                                                                                                                                   |
| ----------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Model selection         | [Config](../../packages/core/src/config/config.ts) uses `parseVisionModelSetting`, `resolveModelId` and unique route matching in `resolveImageGenerationModel`                                                    | Call both parsers directly. Use `models/video-generation-capability.ts` for dedicated routes and credential references. Keep image subscription exceptions local.                               |
| Tool availability       | `setImageModel`, `registerImageGenerationTool`, the [tool registry](../../packages/core/src/tools/tool-registry.ts) and [capability reminder](../../packages/core/src/core/image-generation-reminder.ts)          | Add video selection and registration. Parameterize reminder route detection by tool name and keep separate last-announced states.                                                               |
| Invocation and approval | The [image tool](../../packages/core/src/tools/image-gen.ts) uses `BaseDeclarativeTool`, `Kind.Execute`, `shouldDefer`, default `ask` and an injectable service                                                   | Add video arguments and a media approval summary. Return a receipt via `codeModeFields`. Omit `outputFile` until completion. No video-specific Code Mode function is needed.                    |
| Files and artifacts     | `Storage.assertPathWithinDirectory`, workspace-relative paths and [existing video artifacts](../../packages/web-shell/client/components/artifacts/artifactUtils.ts)                                               | Keep directory checks. Stream the video and any requested last frame and register each with the original session. Keep `downloadPng`, whole-buffer writes and inline images specific to images. |
| Background work         | [Agents](../../packages/core/src/agents/background-tasks.ts) and [Shell](../../packages/core/src/services/backgroundShellRegistry.ts) have lists and notifications. Execution depends on a live agent or process. | Reuse presentation and notifications. Track session jobs by remote ID across restarts without a subprocess or changes to the general scheduler.                                                 |

Concentrate video logic in four Core files. `models/video-generation-capability.ts` resolves custom and subscription routes. `tools/video-gen.ts` handles arguments, approval and the submission receipt. `services/video-generation-service.ts` checks capabilities, maps parameters and handles submission, status and retrieval for both protocols. `services/video-task-manager.ts` tracks recovery and delivery per output within one job record. Settings, registration and both clients still require changes to existing files. Skip a general media base class, a protocol registry and separate tools per operation.

Target interactive CLI and Serve-backed Web Shell first. Disable the new tool where durable sessions, approval or a safe workspace are unavailable. Exclude an always-on service, cross-device migration, a timeline editor and automatic stitching.

## 2. Configuration and invocation

Add `videoModel` in the [settings schema](../../packages/settings/src/config/settingsSchema.ts) with the [auxiliary selector](../../packages/serve/src/support/utils/aux-model-selector.ts) persistence and display redaction rules. For the initial video routes, extend each eligible `modelProviders` entry with `videoOnly: true` and a `videoProtocol` discriminator. Reuse `id`, `baseUrl` and `envKey`. This example is a proposed entry with a placeholder host.

```json
{
  "id": "studio-alias",
  "baseUrl": "https://workspace.example.invalid/api/v1",
  "envKey": "VIDEO_API_KEY",
  "videoOnly": true,
  "videoProtocol": "dashscope-video"
}
```

- **Declaration.** Preserve both fields through [model registration](../../packages/core/src/models/modelRegistry.ts) and configuration merging. Use dedicated entries for custom models. Require both `videoOnly` for picker isolation and `videoProtocol` for request format. Follow the [image capability check](../../packages/core/src/models/image-generation-capability.ts) where a dedicated model already implies generation. Skip another capability switch. Exclude these entries from chat, vision understanding and other auxiliary pickers. Preserve the semantics of `providerProtocol` and `wireApi`.
- **Selection.** Match `authType:id\0baseUrl` exactly in `resolveVideoGenerationModel`. Accept short IDs only when unique. Validate configured `baseUrl` and `envKey` and reuse `normalizeImageGenerationBaseUrl` for HTTPS validation. HTTP-only self-hosted deployments must first enable HTTPS. Prompt for configuration on missing settings, unknown protocols, ambiguous routes or absent credentials. Never auto-select or probe with a billable request. Check workspace trust, safe mode, sandbox and tool policy.
- **Live updates.** Carry `videoModel` through Serve configuration, the [workspace settings](../../packages/cli/src/serve/routes/workspace-settings.ts) allowlist and session reload. Have `setVideoModel` follow the image permission, registration, `ensureTool()` and `setTools()` refresh sequence. Clearing selection must also update direct invocation, deferred discovery and Code Mode. Submitted jobs retain their original routes.
- **CLI and Web Shell.** The [model command](../../packages/cli/src/ui/commands/modelCommand.ts) supports `/model --video [model-id]`. Keep `purpose: "video"` for [configured models](../../packages/cli/src/serve/model-configuration.ts). Web Shell requests `?scene=video` on the [workspace model list](../../packages/cli/src/serve/routes/workspace-models.ts) to merge subscription choices. Persist `videoModel` after selection.
- **Invocation.** Both clients accept natural language without `/video`. Guide setup when needed and preserve drafts and attachments in Web Shell. Reuse attachment controls and defer the optional Generate video shortcut. Questions and analysis never trigger generation.

### Web Shell model settings

Long catalogs push the video selector and save controls below the fold. Limit scrolling to the rows in [ModelManagementSection](../../packages/web-shell/client/components/messages/ModelManagementSection.tsx) and keep column labels visible on desktop. Reset the list position when filtering. In [SettingsMessage](../../packages/web-shell/client/components/messages/SettingsMessage.tsx), group transcription, image and video selectors together. Keep the existing settings components, scope rules, picker details, row actions and advanced settings. Verify keyboard focus, filtering and editing on desktop and narrow screens. No provider or persistence changes are required for this layout.

### Subscription video models

Only accept entries in `data.video` from the current login's `/models/scenes` catalog. Persist `qwen-subscription:<id>`. Missing or empty lists, sign-out and video understanding alone expose no subscription video choices. Check media types against `input_modalities` when declared. Otherwise defer to the service. Pass model IDs through unchanged.

The assumed gateway contract is `dashscope-video`, pending service confirmation. Use OAuth on the fixed gateway for upload policies, creation and polling. Never send subscription tokens to object storage or signed downloads. Bind approval and jobs to the login and persist a route digest without credentials. Pause remote access on account change or scene removal. Token refresh preserves the login. Never replay creation automatically.

Build the candidate list once per picker refresh and recheck the selected route at use time. Derive the operation list and validation from the same protocol and declared input types. The video service supplies authenticated policy requests. The uploader owns caching and transfers.

### Example interaction

| Step       | CLI                                                                                                           | Web Shell                                                                                                                                               |
| ---------- | ------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Request    | “Transition from `@start.png` to `@end.png` over five seconds and save the last frame of the generated clip.” | Drop two images, specify start and end frames and request the generated last frame.                                                                     |
| Approval   | Check inputs, model, charge warning and both expected files. Approve or reject once.                          | Show the same details and actions on the tool card.                                                                                                     |
| Waiting    | Show `vid_a12`, inspect with `/tasks`.                                                                        | Update message card and task list. Both clients accept follow-ups.                                                                                      |
| Completion | Show `generated-videos/vid_a12.mp4` and `generated-videos/vid_a12-last-frame.jpg`.                            | Offer playback and download for the video, preview and download for the image. Both clients accept “Start the next shot from the generated last frame.” |

## 3. Tool contract and media

Add `packages/core/src/tools/video-gen.ts`. Use a discriminated input object so the model describes the operation and media roles. At runtime check allowed fields by operation and reject conflicting or extraneous inputs. Paths in this example are workspace-relative.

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

| `operation` | Media constraints                                                                       | DashScope `reference_task_type` |
| ----------- | --------------------------------------------------------------------------------------- | ------------------------------- |
| `text`      | Prompt required, no media                                                               | `auto`                          |
| `frames`    | At least one of `firstFrame`, `lastFrame`, at most one of each                          | `auto`                          |
| `reference` | Nonempty ordered `references` of images, videos or audio, preserving per-type numbering | `reference`                     |
| `edit`      | One `sourceVideo` and editing instructions. Optional additional references              | `edit`                          |
| `extend`    | One `sourceVideo` and `extendDirection`, without images or audio                        | `extend`                        |

### Protocol mappings and generation parameters

In `video-generation-service.ts`, `validateVideoParams` takes only `videoProtocol` and the requested arguments. The model ID or alias passes unchanged to upload policy and generation requests. Compatible deployments need only configuration. The service decides which options its model accepts.

| Protocol          | Requests the adapter can encode                                                                        |
| ----------------- | ------------------------------------------------------------------------------------------------------ |
| `dashscope-video` | Asynchronous JSON for all five operations, preserving frame roles, media order and explicit options.   |
| `openai-videos`   | Multipart text generation with optional duration and dimensions. Reject unmapped fields before upload. |

Check required inputs, conflicting roles, file safety and protocol mappings before approval. Never infer roles, discard media or downgrade requests. Omit unspecified options and preserve explicit `false`. Changes to the route, media or parameters require new approval. For HTTP 400 and 422, report the status and suggest checking the model, media and parameters. Keep raw errors out of job records. Never resubmit or switch models automatically.

The [DashScope example](https://help.aliyun.com/zh/model-studio/happywan-video-generation-api-reference) illustrates this wire format. Different request schemas require their own mappings.

| Tool fields                            | Mapping and constraints                                                                                                                                                                                                            |
| -------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `prompt` and media                     | Text and edit require instructions. Frames and references are mutually exclusive. Edit and extend need a source video. Check file ownership and media roles. Limit local files to 200 MiB each and the reference list to 70 items. |
| `duration`, `aspect`                   | Accept positive whole seconds. Map explicit `auto` to `-1` and aspect to `ratio`, including `adaptive`.                                                                                                                            |
| `extendDirection`                      | Encode `forward`, `backward` or `both` in the extension prompt. The service determines the returned segment and billing.                                                                                                           |
| `resolution`, `dynamicRange`, `format` | Forward resolution, `dynamic_range` (`sdr` or `hdr`) and `output_format` (`mp4` or `mov`) independently. Local delivery expects MP4 when format is omitted.                                                                        |
| `sound`, `watermark`                   | Map to `audio` and `watermark` when specified. Output audio is independent of audio references.                                                                                                                                    |
| `returnLastFrame`                      | Off by default. Set `return_last_frame=true` to also deliver a JPEG of the generated last frame. The `lastFrame` input image does not imply this output.                                                                           |

### Protocol requests and results

Use a versioned service root for `baseUrl`. Preserve deployment prefixes and append relative paths once. Paths below show standard deployments. Reject unknown protocols. The agent cannot set endpoints, credentials or arbitrary request fields.

**DashScope Video.** Map frames to `first_frame` and `last_frame`, and references to `reference_image`, `reference_video` and `reference_audio` by type. For editing or extension put the source first among `reference_video` entries. Upload local media to temporary storage after approval. Submit `POST /api/v1/services/aigc/video-generation/video-synthesis` with `X-DashScope-Async: enable`. Read `output.task_id`. Branch on `output.task_status` when polling and read `output.video_url` and the requested `output.last_frame_url` only on `SUCCEEDED`.

**OpenAI-compatible Videos (`openai-videos`).** Following [one compatible implementation](https://docs.vllm.ai/projects/vllm-omni/en/latest/serving/videos_api/), send multipart data to `POST /v1/videos` with `model`, `prompt`, `seconds` and `size` as supported. Store `id`, poll `status` via `GET /v1/videos/{id}` and retrieve MP4 from `GET /v1/videos/{id}/content` on completion. If size is supplied, pair 16:9 or 9:16 with 480P, 720P, 1080P or 4K. The deployment must support the resulting pixel dimensions. The basic path returns video only. Reject unmapped options such as last-frame output. Enable a single start frame only when the model explicitly assigns that role to `input_reference`. End frames, multiple references, editing and extension require explicit mappings. Verify Videos support separately from chat compatibility. Reject unsupported operations without falling back to text.

### Media resolution and approval

1. Preserve original file references during [CLI mention handling](../../packages/cli/src/ui/hooks/atCommandProcessor.ts) and Web Shell attachment normalization. Accept workspace-relative paths or session-issued attachment handles. Resolve prior outputs from the originating session’s artifact records. Ask for reselection if only a transcription, thumbnail or stale handle remains. Keep video bytes out of tool arguments.
2. Check workspace read permissions or resolve against the [session attachment root](../../packages/cli/src/runtime/session-attachments-root.ts). Verify ownership, type, size and content digest. Reject directories, escaping links and arbitrary model-supplied remote URLs. The Web Shell [inline attachment](../../packages/web-shell/client/utils/imageIngestion.ts) default is 8 MiB. Use controlled workspace upload plus a reference for larger inputs. If upload is unavailable or too large, ask the user to place the file in the workspace.
3. Default to `ask`. Use one approval summary in both clients with destination host, model, prompt, media roles and names, output options, potential charges and save location. Bind it to the resolved route and file digests. Denial means zero uploads and submissions. Upload the verified bytes after approval. Require renewed consent if content or route changes. This governs transfer to the video provider. Existing chat attachment policies apply separately.
4. Reuse `sniffMediaType` and `hashFileSha256` from [Omni file recognition](../../packages/core/src/omni/recognition.ts). Reuse [probeMediaMetadata](../../packages/core/src/omni/ffmpeg.ts) when checking duration, dimensions, frame rate or codec. Stop before upload and explain any required checks that cannot run. Text-only inputs need no media probe. Give uploaders that reopen paths a private snapshot of approved bytes and clean it up afterwards. Only for DashScope routes verified to support same-origin `/api/v1/uploads` and [temporary files](https://help.aliyun.com/zh/model-studio/get-temporary-file-url/), reuse [DashScopeUploader.uploadFile](../../packages/core/src/omni/upload.ts) with the explicit video endpoint, model and key. Send `X-DashScope-OssResourceResolve: enable` for `oss://`. Never borrow the chat upload endpoint or credentials. The current compatible Videos adapter accepts text only. Local media validation requires `ffprobe`.

## 4. Job lifecycle

Scope `VideoTaskManager` to `workspace + sessionId`. The tool prepares inputs, obtains approval and initiates submission. Use `submitVideo` (including uploads after approval), `getVideoTask` and `downloadVideoOutput` for each protocol. Only the foreground can invoke `submitVideo`. Only the foreground passes a creation callback to the manager. Once the remote ID is durable, track with a session cancellation signal independent of the foreground turn.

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

### Persistence and recovery

Atomically store one owner-only record per job at `Storage.getProjectDir()/video-tasks/<safeSessionId>/<taskId>.json`. Derive a stable local ID from the session, turn and tool call IDs. A provider may reuse a call ID after history compaction. Sample IDs and digests are abbreviated. Keep the remote ID for lookup. Example versioned record follows.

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

Bind `routeKey` to protocol, model, endpoint and credential reference. Re-resolve the original route for remote polling and retrieval. Pause remote requests with guidance for missing config, changed destination or invalid authorization. Registration of saved files needs no remote credentials. Keep keys, signed URLs, media, raw responses and full prompts out of this record. Store notification receipts on the job.

Freeze the approved `outputs` before submission. Every job has a `video` role. Add `lastFrame` only for `returnLastFrame`. Store state, relative path, digest and download attempts per role. Finish registering saved files even if the remote task expires. Retry a failed notification up to three times per session including the first attempt, then retry on reopen. Retry time and sanitized error belong to the job. Keep URLs from `getVideoTask` in memory. Resume from the original record even after model changes.

| Phase                           | Progress and interruption handling                                                                                                                                                                                                                                                                           |
| ------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `submitting`                    | Deduplicate by original call ID. If intent persistence fails, send nothing. Disable automatic creation retries. Persist the remote ID and immediately return `{taskId, phase: "queued"}` without a file or artifact.                                                                                         |
| `submission_unknown`            | A timeout or a crash leaving only intent cannot establish billing. Retain the record and ask the user to verify. If the ID is known but saving fails, show it to the user. Exactly-once submission requires provider support. Never resubmit automatically.                                                  |
| `queued / running`              | Allow one in-flight poll per job. For DashScope use `GET /api/v1/tasks/{task_id}` immediately and then every 15 seconds. Compatible Videos uses its own status endpoint. Back off for network errors, 429 and 5xx. Stop local polling on disposal and respect the next retry time on reopen.                 |
| `downloading / download_failed` | On remote success retrieve video first, then the last frame. Handle failures independently. Refresh missing or expired links by original ID. After bounded retries offer `/tasks retry <taskId>` in CLI and “Retry download” in Web Shell. Fetch only failed outputs still eligible for retrieval.           |
| `publishing / completed`        | Register each file as soon as it is saved. Retry failed registration alone. Notify success only after every expected output is registered and persist the notification receipt. On partial success list available paths and missing items.                                                                   |
| `failed / unavailable`          | Explicit failure and provider cancellation are terminal. DashScope task IDs and result links each have a 24-hour lifetime. Treat `UNKNOWN` as missing or unknown and show retrieval unavailable. Apply the deployment retention policy for compatible Videos. Regeneration needs a new request and approval. |

After three consecutive malformed status responses, pause tracking and keep the remote ID. Reopen the session to resume. A quota rejection on create or an explicit provider failure ends the task. A quota rejection while checking status pauses tracking because the remote outcome is still unknown. Show a safe credit or billing message and use the subscription reset estimate when supplied. Ordinary rate limits still back off. Replaying a call reports its current state and registered paths. Only active tasks promise a future notification. The public `partial` phase preserves the underlying per-file retry eligibility.

Each output moves from `pending` to `saved` to `registered`. Record retrieval failure as `download_failed` and confirmed loss as `unavailable`. Process other ready items during backoff. Show partial delivery when one output is registered and the other has exhausted retries or expired. Preserve usable files. If only the frame is registered, explicitly report that the video is missing. Stop polling when no actionable work remains. No child jobs or separate last-frame endpoint are needed.

- Scan once the original session, artifact store and notification consumers are restored. Use cross-process job locks under the project directory. Re-read and verify workspace, session and active ownership under lock. Abort stale callbacks. Serialize reservations by `sessionId + toolCallId` and return the existing job on replay. Switching sessions, clearing or closing a window does not cancel remote work. Forks do not inherit running jobs. Deletion cleans job records and preserves delivered files. Downloads are capped at 1 GiB per video and 32 MiB per last frame.
- Prefer [downloadMediaUrl](../../packages/core/src/omni/download.ts) for signed DashScope links. Pass a checked private job staging directory under the output directory and a byte cap. Retain public HTTPS, same-origin redirect, proxy and Bun restrictions. Report unsupported environments and keep the job when safe retrieval is unavailable. Authenticated content requests for compatible Videos use the original route and send credentials only to the original service. Prevent cross-origin forwarding. Bound bytes and time, validate the video container or JPEG content by role and clean up temporary files on failure for both paths.
- Stream into a random file inside that staging directory, validate it, persist the digest, then publish atomically without replacement. After a crash, verify an existing file against the digest before continuing. On unrelated collisions, persist a fresh path first. Never overwrite inputs or follow escaping links.

Core reports `active` and `canRetry` in each snapshot. Keep `paused` and `submission_unknown` distinct from failed generation. Do not notify again for errors already returned by the tool. Recover an interrupted submission with an unknown outcome and notify once. After three failed registration attempts, pause with the local path visible. Reopening the session retries registration from the saved file.

## 5. Asynchronous delivery and client integration

### Register before notifying

Image generation writes the file before returning. Video submission returns only a job ID. Its `ToolResult.artifacts` cannot be amended later. For each output, pass the relative path, MIME type, size, original `sessionId`, `turnId` and `toolCallId` to `publishVideoArtifact`. Include `taskId` and `role` in metadata. The artifact store uses the file name as the title, sets `storage: "workspace"` and derives the kind from the role. The clip has `kind: "video"` (`video/mp4` or `video/quicktime`) and the last frame has `kind: "image"` (`image/jpeg`). Obtain a separate receipt for each item in the original turn. Core imports neither CLI nor the bridge.

- In standalone CLI, reuse [SessionArtifactStore](../../packages/acp-bridge/src/session/sessionArtifacts.ts) in the host. Restore the existing journal first and persist through [ChatRecordingService](../../packages/core/src/services/chatRecordingService.ts) event and snapshot writers. Use one writer per session. Never replace an existing snapshot from a fresh empty store.
- Serve uses the existing bridge store. Add an internal `_qwencode/publish_video_artifact` request in [BridgeClient.extMethod](../../packages/acp-bridge/src/bridgeClient.ts). Verify session ownership and workspace, pass the original turn explicitly, perform strict `upsertMany` and reuse `artifact_changed`. Return the artifact ID only after durable registration. The bridge calls back into the child to persist. Run after tool return and outside the session write lock. Test for deadlocks in both directions. Disable this path on older bridges without the capability.
- On lost acknowledgments, reconcile session, canonical path, job ID and output role before retrying. Reuse an existing match and respect explicit removal. Wire CLI to the [notification queue](../../packages/cli/src/ui/hooks/use-llm-stream.ts) and extend ACP [Session.enqueueBackgroundNotification](../../packages/cli/src/acp-integration/session/Session.ts). Both hosts persist and deduplicate by job and event, reconciling notifications on reopen. Use distinct keys for partial delivery and eventual success. Once all expected files are registered, send one success notification with reusable paths labeled by role. Show results independently of a further model response.

Extend the [notification kinds](../../packages/core/src/agents/background-notification-queue.ts) and both host consumers with `kind: "video"`. ACP currently deduplicates on `taskId`. Use `<taskId>:<event>` for initial delivery. Each manual download retry increments the persisted `downloadRound` and uses `<taskId>:<event>:<downloadRound>`. Automatic retries and session restores reuse the same key. Files and task results remain visible through snapshots even when the queue is full or a model response fails.

### Task inspection and retry

- Add video rows to the [CLI tasks command](../../packages/cli/src/ui/commands/tasksCommand.ts) and background dialog. Offer retry only for `download_failed` items. Show phase and elapsed time, then available paths and failures by role. Hide stop controls without a remote cancellation contract.
- List each registered file on its own line with its exact workspace-relative path in backticks. Use `/artifacts` to find registered videos across sessions in the same workspace. Verify the file before handing it to the default player on a local desktop. Completion alone never launches a player. The PNG preview tool rejects video paths before looking up the file.
- Add optional `videoTasks` to [task snapshots](../../packages/cli/src/acp-integration/session/tasksSnapshot.ts), [bridge types](../../packages/acp-bridge/src/status.ts) and [SDK types](../../packages/sdk-typescript/src/daemon/types.ts) so legacy clients cannot mistake a new kind for a cancelable process. Reuse `GET /session/:id/tasks` and `_qwen/session/tasks`. Return only local ID, original call ID, phase, start time, operation, retry eligibility, sanitized error and the roles, states and saved paths in `outputs`. Job and per-output state changes must update the ETag. Only active jobs count as background work and the composer stays usable.
- Add `POST /session/:id/tasks/:taskId/retry-download` and `_qwen/session/tasks/retry_download` through the SDK, [HTTP](../../packages/cli/src/serve/routes/session.ts), [ACP](../../packages/cli/src/serve/acp-http/dispatch.ts) and bridge to the originating session. Require the live session owner in the trusted workspace. Reject unknown jobs, unauthorized clients, old hosts and wrong phases. Never fall back to the primary workspace. Send only the job ID. Select failed downloads on the server and never accept new download URLs. Coalesce concurrent retries.
- Update [useBackgroundTasks](../../packages/web-shell/client/hooks/useBackgroundTasks.ts) for display and polling even when video is the only active work. Update the tool card by original call ID. Compute elapsed time from the start timestamp. Refresh tasks and artifacts on submission, reconnect, individual registrations and terminal transitions. Treat a missing field from older servers as empty.

### Playback and large files

Handle video in [ArtifactPanel](../../packages/web-shell/client/components/artifacts/ArtifactPanel.tsx) before the download-only branch for MP4 and MOV. Reuse image preview for JPEG last frames. Reuse authorized chunk reads for small files and create a Blob URL on demand. Cancel reads and revoke URLs on session change, revision change or unmount. Use native controls without autoplay. Retain download on decode failure. Keep the existing 100 MiB workspace Blob default.

Above the limit, use host file saving where available or stream authorized chunks to disk. Show the workspace path and limitation when the browser lacks support. Playback and download of oversized files in standalone browsers need a separately validated authenticated media transport with Range support. The current `/session/:id/artifacts/:artifactId/content` serves HTML snapshots only. Do not repurpose it or expose signed provider URLs. Oversized files remain a known gap until that transport passes validation.

Defer a media endpoint. If Range playback becomes necessary, read the registered revision by session and artifact ID and verify ownership, workspace and canonical path on every request. Keep access tokens out of URLs.

## 6. Minimum implementation and acceptance

Verify a multi-turn workflow first. Use the previous `image_gen` artifact as the first frame and request the generated last frame. After approval the tool returns a local job ID as soon as the remote ID is durable. Continue chatting, restart and recover MP4 and JPEG in the original session. Use the JPEG to start the next shot. Exercise the other operations through the same flow. The steps below describe implementation order. Decide PR count from the actual changes.

1. **Reuse image entry points.** Pin existing image behavior, then wire selection, dynamic registration, approval summaries and media resolution. Verify receipts with an injected mock service.
2. **Complete asynchronous delivery.** Connect both protocols to one job lifecycle with per-output delivery progress. Verify submission, polling, download, recovery, registration, notification and retry in CLI first.
3. **Connect Serve and Web Shell.** Extend the model list, settings writes, tool cards, task snapshots and artifact panel. The only new cross-client request flows for video are internal acknowledgment of artifact registration and explicit download retry. Keep listing, progress and normal file reads on existing interfaces. Hide entry points on clients missing required capabilities.

Keep both clients and failure recovery. Defer shortcuts and Range playback for oversized files.

| Test                         | Pass condition                                                                                                                                                                                                                                                                                                                                                  |
| ---------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Image regression             | Preserve routing, permissions, reminders, PNG writes and synchronous artifacts for custom DashScope, MiniMax and subscription images. Changing or clearing `videoModel` leaves `imageModel` untouched and vice versa.                                                                                                                                           |
| Routing and intent           | Models with the same name on different endpoints remain distinct. Chat switches preserve selection. Subsequent requests discover the tool in the same session. Advice, analysis and explicit external tools produce 0 built-in submissions.                                                                                                                     |
| Both protocols               | Mock asynchronous DashScope JSON and compatible Videos multipart. Check URL prefixes, authentication, status, signed links and authenticated downloads. Stop safely on proxy restrictions, cross-origin redirects and size limits. Unknown protocols, ambiguous routes and missing credentials never submit.                                                    |
| Input matrix on both clients | Exercise text, start only, end only, paired frames, multimedia references, edit and extension on a capable model. Verify the supported subset and rejection paths on compatible implementations. Assert roles and ordering in requests and reuse of prior outputs. Denial, replaced files and unmapped protocol fields produce 0 media uploads and 0 creations. |
| Protocol and options         | Use aliases for all operations. Verify exact IDs on upload and submission. Exercise identical IDs on different protocols, automatic duration, explicit false, 4K, HDR, MOV and long clips. A provider rejection causes only one creation request.                                                                                                               |
| Multiple outputs             | Deliver only video by default. When requested, attribute MP4 or MOV and JPEG to the original call and reuse each later. Simulate missing frame URL, failed frame download, restart during registration and failed video retrieval. Never re-download or re-register delivered items. Show partial delivery and retry failed items only.                         |
| Fault injection              | Lose the create response, exit after saving the remote ID, interrupt polling, expire links, fill disk, drop publication acknowledgment and crash after notification. At most 1 create per approved call. Successful recovery yields 1 file and 1 artifact per expected role and 1 success notification per job. Unknown submission prompts verification only.   |
| Lifecycle and isolation      | Test an intervening turn, workspace switch, two reconnecting clients, fork, video-only work and legacy SDK. Only the original session polls and receives results. No cross-session retry, duplicate charge requests or credential leakage.                                                                                                                      |
| Delivery                     | CLI path is readable. Web Shell plays and downloads supported MP4 and MOV files and offers frame preview and download. Exercise decode errors, files above 100 MiB, refresh, deletion and download retry. A stale player must never show files from another session.                                                                                            |

Local CLI checks used an isolated HTTPS mock for approval, delivery, restart and manual retry. Live provider verification, billing checks and browser end-to-end testing remain pending.
