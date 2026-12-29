/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { copyFile, lstat, mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { codeModeFields } from '../code-mode/tool-call-runtime.js';
import type { Config } from '../config/config.js';
import { Storage } from '../config/storage.js';
import type { VideoGenerationConfig } from '../models/video-generation-capability.js';
import { getMediaDownloadClient, OmniDownloadError } from '../omni/download.js';
import {
  hashFileSha256,
  recognizeMediaFile,
  extensionForMime,
} from '../omni/recognition.js';
import { getInvocationContext } from '../utils/invocation-context.js';
import {
  promptIdContext,
  toolCallIdContext,
} from '../utils/promptIdContext.js';
import {
  authorizeVideoRoute,
  dashScopeParameters,
  operations,
  videoOperations,
  submitVideo,
  validateVideoParams,
  videoPrompt,
  type VideoGenParams,
  type VideoMedia,
} from '../services/video-generation-service.js';
import {
  VideoTrackingError,
  videoOutputSummary,
} from '../services/video-task-manager.js';
import { ToolNames, ToolDisplayNames } from './tool-names.js';
import { ToolErrorType } from './tool-error.js';
import {
  BaseDeclarativeTool,
  BaseToolInvocation,
  Kind,
  ToolConfirmationOutcome,
  type ToolInfoConfirmationDetails,
  type ToolResult,
} from './tools.js';

const mediaRef = {
  type: 'string',
  minLength: 1,
  maxLength: 4096,
  description:
    'Workspace file path or session attachment path. Never pass URLs or media bytes.',
};
const schema = {
  type: 'object',
  required: ['operation'],
  additionalProperties: false,
  properties: {
    operation: { type: 'string', enum: operations },
    prompt: { type: 'string', minLength: 1, maxLength: 25000 },
    firstFrame: mediaRef,
    lastFrame: mediaRef,
    sourceVideo: mediaRef,
    references: {
      type: 'array',
      minItems: 1,
      maxItems: 70,
      items: mediaRef,
      description:
        'Ordered reference images, videos or audio. Do not mix with firstFrame or lastFrame.',
    },
    duration: {
      anyOf: [
        { type: 'integer', minimum: 1 },
        { type: 'string', enum: ['auto'] },
      ],
    },
    aspect: {
      type: 'string',
      enum: [
        'adaptive',
        '16:9',
        '9:16',
        '4:3',
        '3:4',
        '1:1',
        '21:9',
        'UHD',
        'DCI',
      ],
    },
    resolution: { type: 'string', enum: ['480P', '720P', '1080P', '4K'] },
    sound: { type: 'boolean' },
    watermark: { type: 'boolean' },
    format: { type: 'string', enum: ['mp4', 'mov'] },
    dynamicRange: { type: 'string', enum: ['sdr', 'hdr'] },
    extendDirection: {
      type: 'string',
      enum: ['forward', 'backward', 'both'],
      description: 'Append, prepend, or extend both ends.',
    },
    returnLastFrame: {
      type: 'boolean',
      description: 'Also save the generated final frame as JPEG.',
    },
  },
};

interface Input extends VideoMedia {
  digest: string;
  ref: string;
}

async function inputPath(config: Config, ref: string) {
  const root = config.getTargetDir();
  if (/[\p{Cc}\p{Cf}]/u.test(ref) || ref.includes('://'))
    throw new Error('Use a local media file.');
  const attachment =
    ref.startsWith('attachment:') || path.isAbsolute(ref)
      ? await config.getVideoTaskManager().resolveAttachment(ref)
      : undefined;
  if (!attachment && ref.startsWith('attachment:'))
    throw new Error('Select the attachment again.');
  const file = attachment ?? path.resolve(root, ref);
  if (!attachment)
    Storage.assertPathWithinDirectory(file, root, 'Outside the workspace.');
  const stat = await lstat(file);
  if (!stat.isFile() || stat.size > 200 * 1024 * 1024)
    throw new Error('Expected a regular media file up to 200 MiB.');
  const resolved = await realpath(file);
  if (!attachment)
    Storage.assertPathWithinDirectory(resolved, root, 'Outside the workspace.');
  for (const filePath of new Set([file, resolved])) {
    if (
      config
        .getPermissionManager()
        ?.findMatchingDenyRule({ toolName: ToolNames.READ_FILE, filePath })
    )
      throw new Error('Read denied by policy.');
  }
  return resolved;
}

async function inspectInputs(
  config: Config,
  p: VideoGenParams,
  signal: AbortSignal,
  inputModalities?: readonly string[],
) {
  const inputs: Input[] = [];
  const add = async (
    ref: string,
    role?: 'first_frame' | 'last_frame' | 'source',
  ) => {
    const filePath = await inputPath(config, ref);
    const { modality, detectedMimeType: mimeType } = await recognizeMediaFile(
      filePath,
      {
        signal,
        expectedModality:
          role === 'source' ? 'video' : role ? 'image' : undefined,
      },
    );
    if (inputModalities && !inputModalities.includes(modality))
      throw new Error(
        `The subscription video model does not accept ${modality} input.`,
      );
    const type: VideoMedia['type'] =
      role && role !== 'source' ? role : `reference_${modality}`;
    inputs.push({
      filePath,
      ref,
      type,
      mimeType,
      digest: await hashFileSha256(filePath, signal),
    });
  };
  if (p.firstFrame) await add(p.firstFrame, 'first_frame');
  if (p.lastFrame) await add(p.lastFrame, 'last_frame');
  if (p.sourceVideo) await add(p.sourceVideo, 'source');
  for (const ref of p.references ?? []) await add(ref);
  return inputs;
}

async function checkVideoDelivery(route: VideoGenerationConfig) {
  if (route.videoProtocol !== 'dashscope-video') return;
  try {
    await getMediaDownloadClient();
  } catch (error) {
    if (!(error instanceof OmniDownloadError)) throw error;
    throw new OmniDownloadError(
      'Video generation was not submitted. Downloading results from this model requires Node.js without a configured proxy.',
    );
  }
}

function failure(message: string): ToolResult {
  return {
    llmContent: message,
    returnDisplay: message,
    error: { message, type: ToolErrorType.EXECUTION_FAILED },
  };
}

class VideoGenInvocation extends BaseToolInvocation<
  VideoGenParams,
  ToolResult
> {
  private approved?: { inputs: Input[]; binding: string };
  constructor(
    private readonly config: Config,
    params: VideoGenParams,
  ) {
    super(params);
  }
  override getDescription() {
    return `Generate video (${this.params.operation}) with ${this.config.getVideoGenerationConfig()?.model ?? 'the selected video model'}`;
  }
  override requiresUserInteraction() {
    return true;
  }
  override canAutoApproveOnAllow() {
    return false;
  }
  override getDefaultPermission(): Promise<'ask'> {
    return Promise.resolve('ask');
  }

  private binding() {
    return JSON.stringify([
      this.config.getSessionId(),
      this.config.getTargetDir(),
      this.config.getVideoGenerationConfig(),
      this.params,
    ]);
  }

  override async getConfirmationDetails(
    signal: AbortSignal,
  ): Promise<ToolInfoConfirmationDetails> {
    const route = this.config.getVideoGenerationConfig();
    if (!route || !authorizeVideoRoute(route))
      throw new Error(
        'Select a video model with /model --video and sign in or configure its API key.',
      );
    if (!this.config.getVideoTaskManager().hasHost())
      throw new Error('This session cannot receive background video results.');
    const p = this.params;
    validateVideoParams(route, p);
    const binding = this.binding();
    await checkVideoDelivery(route);
    const inputs = await inspectInputs(
      this.config,
      p,
      signal,
      route.inputModalities,
    );
    const options =
      route.videoProtocol === 'dashscope-video'
        ? dashScopeParameters(p)
        : {
            seconds: p.duration ?? 'provider default',
            aspect: p.aspect ?? 'provider default',
            resolution: p.resolution ?? 'provider default',
            format: 'mp4',
          };
    const prompt = [
      `Send to ${route.baseUrl} · ${route.model} · ${p.operation}. This may incur charges.`,
      ...inputs.map((i) => i.type + ' — ' + i.ref),
      JSON.stringify(options),
      'Unspecified generation options use provider defaults.',
      'Save to generated-videos/ as ' +
        (p.format ?? 'mp4') +
        (p.returnLastFrame ? ' and JPEG last frame' : ''),
      'Prompt: ' + JSON.stringify(videoPrompt(p)),
    ]
      .filter(Boolean)
      .join('\n');
    return {
      type: 'info',
      title: 'Approve video generation?',
      prompt,
      renderPromptAsPlainText: true,
      hideAlwaysAllow: true,
      onConfirm: async (outcome) => {
        this.approved =
          outcome === ToolConfirmationOutcome.ProceedOnce ||
          outcome === ToolConfirmationOutcome.ProceedOnceAndSwitchToDefault
            ? { inputs, binding }
            : undefined;
      },
    };
  }

  async execute(signal: AbortSignal): Promise<ToolResult> {
    const approval = this.approved;
    this.approved = undefined;
    const route = authorizeVideoRoute(this.config.getVideoGenerationConfig());
    const turnId =
      getInvocationContext()?.promptId ?? promptIdContext.getStore();
    const callId = toolCallIdContext.getStore();
    if (
      !approval ||
      approval.binding !== this.binding() ||
      !route ||
      !turnId ||
      !callId
    )
      return failure(
        'A current session and explicit video approval are required.',
      );
    let dir: string | undefined;
    let submitting = false;
    try {
      const media: VideoMedia[] = [];
      for (const input of approval.inputs) {
        signal.throwIfAborted();
        if ((await inputPath(this.config, input.ref)) !== input.filePath)
          return failure('Media changed. Review the request again.');
        dir ??= await mkdtemp(path.join(tmpdir(), 'qwen-video-'));
        const filePath = path.join(
          dir,
          String(media.length) + extensionForMime(input.mimeType),
        );
        await copyFile(input.filePath, filePath);
        if ((await hashFileSha256(filePath, signal)) !== input.digest)
          return failure('Media changed. Review the request again.');
        media.push({ type: input.type, mimeType: input.mimeType, filePath });
      }
      signal.throwIfAborted();
      if (approval.binding !== this.binding())
        return failure('Video route changed. Review the request again.');
      await checkVideoDelivery(route);
      signal.throwIfAborted();
      const job = await this.config
        .getVideoTaskManager()
        .submit(this.params, route, turnId, callId, async (owner) => {
          if (approval.binding !== this.binding())
            throw new Error('Video route changed.');
          submitting = true;
          return submitVideo(
            route,
            this.params,
            media,
            AbortSignal.any([signal, owner]),
          );
        });
      if (job.phase === 'submitting')
        return failure(
          'Video submission unconfirmed. Check /tasks and the provider. Do not resubmit.',
        );
      if (job.phase === 'submission_unknown')
        return failure(
          `${job.error} Do not report background progress or promise delivery.`,
        );
      if (job.phase === 'failed')
        return failure(
          `Video generation failed. ${job.error} Background tracking is inactive.`,
        );
      const summary = `Video task ${job.taskId} is ${job.phase}.`;
      if (!job.active && job.phase !== 'completed') {
        return failure(
          [
            summary,
            job.error,
            ...videoOutputSummary(
              job.outputs.filter((o) => o.state === 'registered'),
            ),
            job.canRetry && `Retry download with /tasks retry ${job.taskId}.`,
            'Background tracking is inactive. Do not resubmit.',
          ]
            .filter(Boolean)
            .join('\n'),
        );
      }
      const receipt =
        job.phase === 'completed'
          ? [summary, ...videoOutputSummary(job.outputs)].join('\n')
          : `${summary} Check /tasks. Do not resubmit. The session will be notified on completion.`;
      return {
        llmContent:
          receipt +
          ' Share the exact video file path unchanged when available. Do not call display_image or launch a player.',
        returnDisplay: receipt,
        ...codeModeFields(() => ({ taskId: job.taskId, phase: job.phase })),
      };
    } catch (error) {
      return failure(
        error instanceof VideoTrackingError ||
          error instanceof OmniDownloadError
          ? error.message
          : submitting
            ? 'Video submission unconfirmed. Do not resubmit or promise delivery. Check /tasks and the provider.'
            : 'Video was not submitted. Check the local inputs and session before retrying.',
      );
    } finally {
      if (dir) await rm(dir, { recursive: true, force: true });
    }
  }
}

export class VideoGenTool extends BaseDeclarativeTool<
  VideoGenParams,
  ToolResult
> {
  static readonly Name = ToolNames.VIDEO_GEN;
  override readonly codeModeResultSignature = 'taskId: string; phase: string';
  constructor(private readonly config: Config) {
    super(
      VideoGenTool.Name,
      ToolDisplayNames.VIDEO_GEN,
      'Generate a video in the background from text, first/last frames, references, editing or extension when supported. Use only for explicit generation requests. Respect requests for external tools. Never submit for advice or analysis. Clarify ambiguous media roles. Use workspace or session attachment paths. The result is a job receipt, not a saved file.',
      Kind.Execute,
      schema,
      true,
      false,
      true,
      false,
      'video generation movie animate image to video clip edit extend',
    );
  }
  override get schema() {
    const declaration = super.schema;
    const route = this.config.getVideoGenerationConfig();
    if (!route) return declaration;
    const allowed = videoOperations(route);
    declaration.parametersJsonSchema = {
      ...schema,
      properties: {
        ...schema.properties,
        operation: { ...schema.properties.operation, enum: allowed },
      },
    };
    declaration.description +=
      ' Available operations: ' +
      allowed.join(', ') +
      '.' +
      (route.videoProtocol === 'openai-videos'
        ? ' Use a prompt, optional integer duration and optionally resolution with 16:9 or 9:16 aspect.'
        : ' The provider validates model-specific options. Omit unspecified options.');
    if (route.inputModalities)
      declaration.description +=
        ' Declared inputs: ' + route.inputModalities.join(', ') + '.';
    return declaration;
  }
  protected override validateToolParamValues(params: VideoGenParams) {
    const route = this.config.getVideoGenerationConfig();
    if (!route) return 'Select a video model with /model --video.';
    try {
      validateVideoParams(route, params);
      return null;
    } catch (error) {
      return (error as Error).message;
    }
  }
  protected createInvocation(params: VideoGenParams) {
    return new VideoGenInvocation(this.config, structuredClone(params));
  }
}
