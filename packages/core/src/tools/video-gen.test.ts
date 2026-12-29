/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, it, vi, expect } from 'vitest';
import { mkdtemp, readFile, writeFile, rm, symlink } from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import type { VideoGenerationConfig } from '../models/video-generation-capability.js';
import type { VideoTaskSnapshot } from '../services/video-task-manager.js';
import type { Config } from '../config/config.js';
import { runInToolCallContext } from '../utils/promptIdContext.js';
import * as runtime from '../utils/runtimeFetchOptions.js';
import { ToolConfirmationOutcome } from './tools.js';
import { VideoGenTool } from './video-gen.js';
import {
  submitVideo,
  type VideoGenParams,
} from '../services/video-generation-service.js';

vi.mock('../omni/ffmpeg.js', async (original) => ({
  ...(await original<typeof import('../omni/ffmpeg.js')>()),
  probeMediaMetadata: vi.fn(async () => ({
    width: 192,
    height: 108,
    durationMs: 61000,
    frameRate: 15,
    codec: 'av1',
  })),
}));
vi.mock('../services/video-generation-service.js', async (original) => ({
  ...(await original<
    typeof import('../services/video-generation-service.js')
  >()),
  submitVideo: vi.fn(async () => 'remote'),
}));
let currentRoute: VideoGenerationConfig;
const route: VideoGenerationConfig = {
  baseUrl: 'https://test.example/api/v1',
  videoProtocol: 'dashscope-video',
  apiKeyEnv: 'VID_TEST_KEY',
  model: 'studio-alias',
};
const submit = vi.fn(
  async (
    _p: VideoGenParams,
    _r: unknown,
    _turn: string,
    _id: string,
    send: (signal: AbortSignal) => Promise<string>,
  ): Promise<
    Pick<
      VideoTaskSnapshot,
      'phase' | 'taskId' | 'active' | 'outputs' | 'error' | 'canRetry'
    >
  > => {
    await send(signal);
    return {
      phase: 'queued',
      taskId: 'vid_test',
      active: true,
      outputs: [],
      canRetry: false,
    };
  },
);
const signal = new AbortController().signal;
const deny = vi.fn();
let tool: VideoGenTool;
let dir: string;
let sessionId: string;
function execute(invocation: ReturnType<VideoGenTool['build']>) {
  return runInToolCallContext('p1', 'c1', () => invocation.execute(signal));
}
beforeEach(async () => {
  vi.clearAllMocks();
  for (const key of ['http_proxy', 'https_proxy', 'all_proxy']) {
    vi.stubEnv(key, undefined);
    vi.stubEnv(key.toUpperCase(), undefined);
  }
  currentRoute = route;
  vi.stubEnv('VID_TEST_KEY', 'private-token');
  sessionId = 's';
  dir = await mkdtemp(path.join(tmpdir(), 'video-gen-tool-'));
  await writeFile(
    path.join(dir, 'a.png'),
    Buffer.from('89504e470d0a1a0a', 'hex'),
  );
  await writeFile(
    path.join(dir, 'b.jpg'),
    Buffer.from('ffd8ffe000104a4649460001', 'hex'),
  );
  await writeFile(
    path.join(dir, 'c.mp4'),
    Buffer.from('000000186674797069736f6d00000000', 'hex'),
  );
  await writeFile(
    path.join(dir, 'd.wav'),
    Buffer.from('524946460000000057415645', 'hex'),
  );
  tool = new VideoGenTool({
    getTargetDir: () => dir,
    getSessionId: () => sessionId,
    getVideoGenerationConfig: () => currentRoute,
    getVideoTaskManager: () => ({
      submit,
      hasHost: () => true,
      resolveAttachment: () => undefined,
    }),
    getPermissionManager: () => ({ findMatchingDenyRule: deny }),
  } as unknown as Config);
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(dir, { recursive: true, force: true });
});
describe('video_gen', () => {
  it.each([
    'Submission unconfirmed. No provider task ID was received.',
    'Remote task remote-id submitted. Local tracking failed. Do not resubmit.',
  ])(
    'preserves the provider receipt when tracking is inactive: %s',
    async (error) => {
      submit.mockResolvedValueOnce({
        phase: 'submission_unknown',
        active: false,
        outputs: [],
        canRetry: false,
        taskId: 'vid_test',
        error,
      });
      const inv = tool.build({ operation: 'text', prompt: 'sky' });
      await (
        await inv.getConfirmationDetails(signal)
      ).onConfirm(ToolConfirmationOutcome.ProceedOnce);
      const result = await execute(inv);
      expect(result.error).toBeDefined();
      expect(result.llmContent).toBe(
        error + ' Do not report background progress or promise delivery.',
      );
    },
  );

  it.each([
    'completed',
    'partial',
    'paused',
    'unavailable',
    'download_failed',
  ] as const)(
    'reports %s on replay without promising a later delivery',
    async (phase) => {
      const saved = phase === 'completed' || phase === 'partial';
      submit.mockResolvedValueOnce({
        phase,
        taskId: 'vid_test',
        active: false,
        canRetry: phase === 'partial' || phase === 'download_failed',
        outputs: saved
          ? [
              {
                role: 'video',
                state: 'registered',
                workspacePath: 'generated-videos/exact.mp4',
              },
            ]
          : [],
        error: phase === 'paused' ? 'quota exhausted' : undefined,
      });
      const inv = tool.build({ operation: 'text', prompt: 'sky' });
      await (
        await inv.getConfirmationDetails(signal)
      ).onConfirm(ToolConfirmationOutcome.ProceedOnce);
      const result = await execute(inv);
      expect(result.llmContent).toContain(phase);
      expect(result.llmContent).not.toContain('will be notified');
      expect(Boolean(result.error)).toBe(phase !== 'completed');
      if (saved)
        expect(result.llmContent).toContain('generated-videos/exact.mp4');
      if (phase === 'paused')
        expect(result.returnDisplay).toContain('quota exhausted');
      if (phase === 'partial')
        expect(result.returnDisplay).toContain('/tasks retry vid_test');
      expect(submitVideo).not.toHaveBeenCalled();
    },
  );
  it('refuses signed URL delivery before approval on Bun, including subscription routes', async () => {
    const detect = vi.spyOn(runtime, 'detectRuntime').mockReturnValue('bun');
    try {
      for (const candidate of [
        route,
        {
          model: 'subscription',
          baseUrl: route.baseUrl,
          subscriptionIdentity: 'login',
          videoProtocol: 'dashscope-video',
        } as const,
      ]) {
        currentRoute = candidate;
        await expect(
          tool
            .build({ operation: 'frames', firstFrame: 'a.png' })
            .getConfirmationDetails(signal),
        ).rejects.toThrow(/Node/);
      }
      expect(submit).not.toHaveBeenCalled();
    } finally {
      detect.mockRestore();
    }
  });

  it('checks proxy support again after approval and still allows direct Videos delivery', async () => {
    const params = { operation: 'text', prompt: 'sky' } as const;
    const inv = tool.build(params);
    await (
      await inv.getConfirmationDetails(signal)
    ).onConfirm(ToolConfirmationOutcome.ProceedOnce);
    vi.stubEnv('HTTPS_PROXY', 'http://proxy.example');
    await expect(
      tool.build(params).getConfirmationDetails(signal),
    ).rejects.toThrow(/proxy/);
    expect((await execute(inv)).error?.message).toMatch(/proxy/);
    expect(submit).not.toHaveBeenCalled();
    currentRoute = { ...route, videoProtocol: 'openai-videos' };
    const compatible = tool.build(params);
    await (
      await compatible.getConfirmationDetails(signal)
    ).onConfirm(ToolConfirmationOutcome.ProceedOnce);
    expect((await execute(compatible)).error).toBeUndefined();
    expect(submit).toHaveBeenCalledTimes(1);
  });

  it.each([
    [['text'], ['text']],
    [
      ['text', 'image'],
      ['text', 'frames', 'reference'],
    ],
    [
      ['text', 'audio'],
      ['text', 'reference'],
    ],
    [
      ['text', 'video'],
      ['text', 'reference', 'edit', 'extend'],
    ],
    [undefined, ['text', 'frames', 'reference', 'edit', 'extend']],
  ] as const)(
    'uses the same operation list for declarations and validation with %j',
    (inputModalities, expected) => {
      currentRoute = {
        model: 'alias',
        videoProtocol: 'dashscope-video',
        baseUrl: route.baseUrl,
        subscriptionIdentity: 'login',
        inputModalities,
      };
      expect(tool.schema.description).toContain(
        'Available operations: ' + expected.join(', ') + '.',
      );
      expect(tool.schema.parametersJsonSchema).toMatchObject({
        properties: { operation: { enum: expected } },
      });
      if (!inputModalities?.some((m) => m === 'image') && inputModalities)
        expect(() =>
          tool.build({ operation: 'frames', firstFrame: 'a.png' }),
        ).toThrow();
      currentRoute = route;
      expect(tool.schema.description).toContain('frames');
    },
  );
  it('checks subscription media inputs before approval and binds consent to the signed-in account', async () => {
    currentRoute = {
      model: 'sub-alias',
      subscriptionIdentity: 'first-login',
      inputModalities: ['text', 'image'],
      videoProtocol: 'dashscope-video',
      baseUrl: 'https://api.qwen.ai/api/v1',
    };
    const params = { operation: 'frames', firstFrame: 'a.png' } as const;
    await expect(
      tool
        .build({ operation: 'reference', references: ['c.mp4'] })
        .getConfirmationDetails(signal),
    ).rejects.toThrow('does not accept video');
    const inv = tool.build(params);
    const details = await inv.getConfirmationDetails(signal);
    expect(JSON.stringify(details)).not.toContain('first-login');
    await details.onConfirm(ToolConfirmationOutcome.ProceedOnce);
    currentRoute = { ...currentRoute, subscriptionIdentity: 'other-login' };
    expect((await execute(inv)).error).toBeDefined();
    expect(submit).not.toHaveBeenCalled();
  });
  it('stops before approval without a host for durable delivery', async () => {
    const unsupported = new VideoGenTool({
      getVideoGenerationConfig: () => route,
      getVideoTaskManager: () => ({ hasHost: () => false }),
    } as unknown as Config);
    await expect(
      unsupported
        .build({ operation: 'text', prompt: 'sky' })
        .getConfirmationDetails(signal),
    ).rejects.toThrow('cannot receive background video results');
    expect(submit).not.toHaveBeenCalled();
  });
  it('updates model hints when the active route changes without exposing credentials', () => {
    expect(tool.schema.description).toContain(
      'text, frames, reference, edit, extend',
    );
    const compatibleTool = new VideoGenTool({
      getVideoGenerationConfig: () => ({
        ...route,
        videoProtocol: 'openai-videos',
      }),
    } as unknown as Config);
    expect(compatibleTool.schema.description).toContain(
      'Available operations: text.',
    );
    expect(compatibleTool.schema.description).not.toMatch(
      /VID_TEST_KEY|test.example|private-token/,
    );
  });
  it('passes explicit editing parameters through approval for a deployment alias', async () => {
    const params: VideoGenParams = {
      operation: 'edit',
      sourceVideo: 'c.mp4',
      prompt: 'add snow',
      duration: 60,
      aspect: '16:9',
      dynamicRange: 'hdr',
      resolution: '720P',
    };
    const inv = tool.build(params);
    const info = await inv.getConfirmationDetails(signal);
    expect(JSON.stringify(info)).toContain('studio-alias');
    expect(tool.schema.description).not.toMatch(
      /2–45|requires 4K|verified mapping/,
    );
    await info.onConfirm(ToolConfirmationOutcome.ProceedOnce);
    await execute(inv);
    expect(submitVideo).toHaveBeenCalledWith(
      expect.objectContaining({ model: 'studio-alias' }),
      params,
      [expect.objectContaining({ type: 'reference_video' })],
      expect.any(AbortSignal),
    );
  });
  it('rejects media that does not match its requested role before approval', async () => {
    await expect(
      tool
        .build({ operation: 'frames', firstFrame: 'c.mp4' })
        .getConfirmationDetails(signal),
    ).rejects.toThrow(/image/);
    expect(submitVideo).not.toHaveBeenCalled();
  });
  it('requires explicit approval even with allow rules and never submits on denial', async () => {
    const inv = tool.build({ operation: 'text', prompt: 'sky' });
    expect(inv.requiresUserInteraction?.()).toBe(true);
    expect(await inv.getDefaultPermission()).toBe('ask');
    const details = await inv.getConfirmationDetails(signal);
    expect(details).toMatchObject({ type: 'info', hideAlwaysAllow: true });
    expect(JSON.stringify(details)).not.toContain('private-token');
    await details.onConfirm(ToolConfirmationOutcome.Cancel);
    expect((await execute(inv)).error).toBeDefined();
    expect(submit).not.toHaveBeenCalled();
  });
  it.each<[VideoGenParams, string[]]>([
    [{ operation: 'frames', firstFrame: 'a.png' }, ['first_frame']],
    [{ operation: 'frames', lastFrame: 'b.jpg' }, ['last_frame']],
    [
      {
        operation: 'frames',
        firstFrame: 'a.png',
        lastFrame: 'b.jpg',
        returnLastFrame: true,
      },
      ['first_frame', 'last_frame'],
    ],
    [
      { operation: 'reference', references: ['c.mp4', 'd.wav', 'a.png'] },
      ['reference_video', 'reference_audio', 'reference_image'],
    ],
    [
      {
        operation: 'edit',
        sourceVideo: 'c.mp4',
        references: ['b.jpg'],
        prompt: 'add logo',
      },
      ['reference_video', 'reference_image'],
    ],
    [
      { operation: 'extend', sourceVideo: 'c.mp4', extendDirection: 'forward' },
      ['reference_video'],
    ],
  ])(
    'preserves media roles for %j and returns a receipt only',
    async (p, roles) => {
      const inv = tool.build(p);
      const info = await inv.getConfirmationDetails(signal);
      expect(JSON.stringify(info)).toContain('test.example');
      expect(submitVideo).not.toHaveBeenCalled();
      await info.onConfirm(ToolConfirmationOutcome.ProceedOnce);
      const result = await execute(inv);
      expect(result.llmContent).toContain('vid_test');
      expect(result.llmContent).toContain('Do not call display_image');
      expect(result.returnDisplay).not.toContain('display_image');
      expect(result.artifacts).toBeUndefined();
      expect(submit.mock.calls[0]?.slice(2, 4)).toEqual(['p1', 'c1']);
      const media = vi.mocked(submitVideo).mock.calls[0]![2];
      expect(media.map((m) => m.type)).toEqual(roles);
      await expect(readFile(media[0]!.filePath)).rejects.toMatchObject({
        code: 'ENOENT',
      });
      await execute(inv);
      expect(submitVideo).toHaveBeenCalledTimes(1);
    },
  );
  it('refuses changed media and a stale session after approval', async () => {
    for (const change of ['media', 'session']) {
      const inv = tool.build({ operation: 'frames', firstFrame: 'a.png' });
      const details = await inv.getConfirmationDetails(signal);
      await details.onConfirm(ToolConfirmationOutcome.ProceedOnce);
      if (change === 'media')
        await writeFile(
          path.join(dir, 'a.png'),
          Buffer.from('89504e470d0a1a0a00', 'hex'),
        );
      else sessionId = 'other';
      expect((await execute(inv)).error).toBeDefined();
    }
    expect(submit).not.toHaveBeenCalled();
  });
  it('rejects formats that cannot be restored from a video task', () => {
    expect(() =>
      tool.build({
        operation: 'text',
        prompt: 'clip',
        format: 'webm',
      } as unknown as VideoGenParams),
    ).toThrow();
  });

  it('reports an input lost after approval as not submitted', async () => {
    const inv = tool.build({ operation: 'frames', firstFrame: 'a.png' });
    const details = await inv.getConfirmationDetails(signal);
    await details.onConfirm(ToolConfirmationOutcome.ProceedOnce);
    await rm(path.join(dir, 'a.png'));
    expect((await execute(inv)).error?.message).toContain('not submitted');
    expect(submit).not.toHaveBeenCalled();
  });

  it('refuses escaping symlinks, deny rules and arbitrary URL parameters', async () => {
    const outside = await mkdtemp(path.join(tmpdir(), 'video-escape-'));
    try {
      await writeFile(
        path.join(outside, 'foo.png'),
        Buffer.from('89504e470d0a1a0a', 'hex'),
      );
      await symlink(outside, path.join(dir, 'outside'), 'junction');
      await expect(
        tool
          .build({ operation: 'frames', firstFrame: 'outside/foo.png' })
          .getConfirmationDetails(signal),
      ).rejects.toThrow('Outside the workspace');
    } finally {
      await rm(outside, { recursive: true, force: true });
    }
    for (const ref of ['https://evil.example/key', '../secret.jpg']) {
      await expect(
        tool
          .build({ operation: 'frames', firstFrame: ref })
          .getConfirmationDetails(signal),
      ).rejects.toThrow();
    }
    deny.mockReturnValueOnce('deny');
    await expect(
      tool
        .build({ operation: 'frames', firstFrame: 'a.png' })
        .getConfirmationDetails(signal),
    ).rejects.toThrow('denied');
    expect(() =>
      tool.build({
        operation: 'text',
        prompt: 'x',
        endpoint: 'bad',
      } as VideoGenParams),
    ).toThrow();
    expect(submitVideo).not.toHaveBeenCalled();
  });
});
