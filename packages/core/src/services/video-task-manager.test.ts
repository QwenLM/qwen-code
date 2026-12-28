/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs/promises';
import {
  mkdtemp,
  readFile,
  readdir,
  rm,
  writeFile,
  mkdir,
  symlink,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import lockfile from 'proper-lockfile';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Config } from '../config/config.js';
import { ideContextStore } from '../ide/ideContext.js';
import type { VideoGenerationConfig } from '../models/video-generation-capability.js';
import * as recognition from '../omni/recognition.js';
import * as atomic from '../utils/atomicFileWrite.js';
import { VideoTaskManager, type VideoTaskHost } from './video-task-manager.js';
import {
  VideoQuotaError,
  VideoResponseError,
  VideoHttpError,
  VideoUploadError,
  downloadVideoOutput,
  getVideoTask,
} from './video-generation-service.js';

vi.mock('node:fs/promises', async (original) => ({
  ...(await original<typeof fs>()),
}));

vi.mock('./video-generation-service.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./video-generation-service.js')>()),
  getVideoTask: vi.fn(),
  downloadVideoOutput: vi.fn(),
}));

const route: VideoGenerationConfig = {
  model: 'studio-alias',
  videoProtocol: 'dashscope-video',
  apiKeyEnv: 'TEST_VIDEO_KEY',
  baseUrl: 'https://example.org/api/v1',
};
const bytes = Buffer.from('000000186674797069736f6d00000000', 'hex');
const frame = Buffer.from('ffd8ffe000104a4649460001', 'hex');
const create = vi.fn(async () => 'remote-id');
const publish = vi.fn<VideoTaskHost['publish']>();
const notify = vi.fn<VideoTaskHost['notify']>();
let dir: string;
let manager: VideoTaskManager;
let config: Config;
let session: string;
const record = (id: string) =>
  path.join(dir, 'video-tasks', session, id + '.json');
const start = (withFrame = false) =>
  manager.submit(
    { operation: 'text', prompt: 'private', returnLastFrame: withFrame },
    route,
    'turn1',
    'call1',
    create,
  );
const resume = () => {
  manager?.dispose();
  manager = new VideoTaskManager(config);
  manager.setHost({ publish, notify });
};
const ready = async (phase: string) =>
  vi.waitFor(
    async () => {
      const [job] = manager.list();
      expect(job?.phase).toBe(phase);
      // Poll acceleration advances Date beyond the default lock expiry while
      // the notification receipt is still being written. Wait for release.
      expect(
        await lockfile.check(record(job!.taskId), {
          realpath: false,
          stale: Infinity,
        }),
      ).toBe(false);
    },
    { interval: 20, timeout: 3500 },
  );
beforeEach(async () => {
  vi.clearAllMocks();
  vi.stubEnv('TEST_VIDEO_KEY', 'test-secret');
  dir = await mkdtemp(path.join(tmpdir(), 'video-jobs-'));
  session = 'origin';
  config = {
    storage: { getProjectDir: () => dir },
    getTargetDir: () => dir,
    getSessionId: () => session,
    canRunVideoTasks: () => true,
    getVideoModelSetting: () => route.model,
    resolveVideoGenerationModel: vi.fn(() => route),
    assertCanStartTurn: async () => {},
  } as unknown as Config;
  vi.mocked(getVideoTask).mockResolvedValue({
    state: 'ready',
    video: 'https://private/?sig=hidden',
    lastFrame: 'https://private/?sig=frame',
  });
  vi.mocked(downloadVideoOutput).mockImplementation(
    async (_route, _id, _status, role, stage) => {
      const file = path.join(stage, 'result.part');
      await writeFile(file, role === 'video' ? bytes : frame);
      return file;
    },
  );
  publish.mockImplementation(
    async (input) => 'artifact-' + input.metadata.role,
  );
  notify.mockResolvedValue(undefined);
  resume();
});
afterEach(async () => {
  manager.dispose();
  vi.restoreAllMocks();
  vi.useRealTimers();
  vi.unstubAllEnvs();
  await rm(dir, { recursive: true, force: true });
});
describe('VideoTaskManager', () => {
  it('can submit when the same host gains workspace trust', async () => {
    const gate = vi.spyOn(config, 'canRunVideoTasks').mockReturnValue(false);
    resume();
    gate.mockReturnValue(true);
    expect((await start()).phase).toBe('queued');
    expect(create).toHaveBeenCalledTimes(1);
  });

  function acceleratePoll() {
    vi.useFakeTimers({ toFake: ['Date'] });
    const native = globalThis.setTimeout;
    return vi
      .spyOn(globalThis, 'setTimeout')
      .mockImplementation((fn, ms, ...args) => {
        if (ms === 15000) vi.setSystemTime(Date.now() + ms);
        return native(fn, ms === 15000 ? 10 : ms, ...args);
      });
  }

  async function resumeAtRetry(file: string, publications?: number) {
    await vi.waitFor(async () => {
      if (publications !== undefined)
        expect(publish).toHaveBeenCalledTimes(publications);
      expect(JSON.parse(await readFile(file, 'utf8')).retryAt).toBeTypeOf(
        'number',
      );
    });
    manager.dispose();
    const stored = JSON.parse(await readFile(file, 'utf8'));
    delete stored.retryAt;
    await writeFile(file, JSON.stringify(stored));
    resume();
  }

  function failVideoRegistrationTwice() {
    publish
      .mockRejectedValueOnce(new Error('offline'))
      .mockRejectedValueOnce(new Error('offline'));
    const download = vi.mocked(downloadVideoOutput);
    return download.mockImplementationOnce(download.getMockImplementation()!);
  }

  it('keeps the remote ID and stops tracking if the queued receipt cannot be saved', async () => {
    const write = vi.spyOn(atomic, 'atomicWriteFile');
    create.mockImplementationOnce(async () => {
      write.mockRejectedValueOnce(new Error('ENOSPC'));
      return 'remote-id';
    });
    try {
      await expect(start()).rejects.toThrow('Remote task remote-id submitted');
      const [task] = manager.list();
      expect(task).toMatchObject({
        phase: 'submission_unknown',
        active: false,
        error: expect.stringContaining('remote-id'),
      });
      expect(await start()).toEqual(task);
      expect(create).toHaveBeenCalledTimes(1);
      expect(getVideoTask).not.toHaveBeenCalled();
    } finally {
      write.mockRestore();
    }
  });

  it('deduplicates reused call IDs only within the same turn', async () => {
    const first = await start();
    await ready('completed');
    const next = () =>
      manager.submit(
        { operation: 'text', prompt: 'another video' },
        route,
        'turn2',
        'call1',
        create,
      );
    const second = await next();
    expect(second.taskId).not.toBe(first.taskId);
    expect((await next()).taskId).toBe(second.taskId);
    expect(create).toHaveBeenCalledTimes(2);
  });

  it('bounds unreadable file retries and resumes registration without downloading again', async () => {
    const timer = acceleratePoll();
    const digest = vi.spyOn(recognition, 'hashFileSha256');
    try {
      publish.mockImplementationOnce(async () => {
        digest.mockRejectedValue(new Error('EACCES'));
        throw new Error('offline');
      });
      await start();
      await ready('paused');
      expect(manager.list()[0]).toMatchObject({
        active: false,
        outputs: [{ state: 'saved' }],
      });
      expect(timer.mock.calls.filter(([, ms]) => ms === 15000)).toHaveLength(2);
    } finally {
      digest.mockRestore();
      timer.mockRestore();
    }
    resume();
    await ready('completed');
    expect(downloadVideoOutput).toHaveBeenCalledTimes(1);
    expect(publish).toHaveBeenCalledTimes(2);
  });

  it('notifies once per manual download round even when it fails again', async () => {
    acceleratePoll();
    vi.mocked(downloadVideoOutput).mockRejectedValue(new Error('offline'));
    const job = await start();
    await ready('download_failed');
    await manager.retryDownload(job.taskId);
    await ready('download_failed');
    resume();
    await ready('download_failed');
    expect(downloadVideoOutput).toHaveBeenCalledTimes(6);
    expect(create).toHaveBeenCalledTimes(1);
    expect(notify.mock.calls.map((call) => call[3])).toEqual([
      job.taskId + ':failed',
      job.taskId + ':failed:1',
    ]);
  });

  it.each(['read', 'lock'] as const)(
    'pauses an active task after repeated %s failures and resumes without resubmission',
    async (failure) => {
      const job = await start();
      const timer = acceleratePoll();
      const access =
        failure === 'read'
          ? vi.spyOn(fs, 'readFile')
          : vi.spyOn(lockfile, 'lock');
      try {
        access.mockRejectedValue(new Error('EACCES'));
        await ready('paused');
        expect(manager.list()[0]).toMatchObject({
          active: false,
          taskId: job.taskId,
        });
        expect(access).toHaveBeenCalledTimes(3);
        expect(timer.mock.calls.filter(([, ms]) => ms === 15000)).toHaveLength(
          2,
        );
        expect(getVideoTask).not.toHaveBeenCalled();
      } finally {
        access.mockRestore();
        timer.mockRestore();
      }
      resume();
      await ready('completed');
      expect(create).toHaveBeenCalledTimes(1);
    },
  );

  it('resumes queued work only when IDE trust returns on the same host', async () => {
    const gate = vi.spyOn(config, 'canRunVideoTasks');
    const trust = (isTrusted: boolean) => {
      gate.mockReturnValue(isTrusted);
      ideContextStore.set({ workspaceState: { isTrusted } }, [dir]);
    };
    try {
      await start();
      trust(false);
      expect(manager.list()).toEqual([]);
      expect(getVideoTask).not.toHaveBeenCalled();
      trust(true);
      await ready('completed');
      expect(create).toHaveBeenCalledTimes(1);
      expect(getVideoTask).toHaveBeenCalledTimes(1);
      manager.dispose();
      gate.mockClear();
      trust(false);
      expect(gate).not.toHaveBeenCalled();
    } finally {
      ideContextStore.clear();
    }
  });

  it('bounds retries when a session cannot read the task on reopen', async () => {
    await start();
    manager.dispose();
    const admit = vi
      .spyOn(config, 'assertCanStartTurn')
      .mockRejectedValue(new Error('writer unavailable'));
    const timer = acceleratePoll();
    resume();
    await vi.waitFor(() => expect(admit).toHaveBeenCalledTimes(3));
    expect(timer.mock.calls.filter(([, ms]) => ms === 15000)).toHaveLength(2);
    expect(getVideoTask).not.toHaveBeenCalled();
    expect(manager.list()).toEqual([]);
  });

  it('stops retrying terminal notifications until reopen', async () => {
    const timer = acceleratePoll();
    vi.mocked(getVideoTask).mockResolvedValueOnce({ state: 'failed' });
    notify.mockRejectedValue(new Error('offline'));
    await start();
    await vi.waitFor(() => expect(notify).toHaveBeenCalledTimes(3));
    await ready('failed');
    expect(timer.mock.calls.filter(([, ms]) => ms === 15000)).toHaveLength(2);
    notify.mockResolvedValue(undefined);
    resume();
    await ready('failed');
    expect(notify).toHaveBeenCalledTimes(4);
    expect(getVideoTask).toHaveBeenCalledTimes(1);
  });

  it.each([401, 403])(
    'pauses on content HTTP %s without consuming download retries',
    async (status) => {
      const timer = acceleratePoll();
      const compatible = { ...route, videoProtocol: 'openai-videos' } as const;
      vi.mocked(config.resolveVideoGenerationModel).mockReturnValue(compatible);
      const download = vi.mocked(downloadVideoOutput);
      download.mockRejectedValueOnce(new VideoHttpError(status));
      try {
        await manager.submit(
          { operation: 'text', prompt: 'test' },
          compatible,
          'turn1',
          'call1',
          create,
        );
        await ready('paused');
        expect(manager.list()[0]).toMatchObject({
          active: false,
          canRetry: false,
          outputs: [{ state: 'pending' }],
        });
        expect(download).toHaveBeenCalledTimes(1);
        expect(notify).not.toHaveBeenCalled();
        manager.resumePaused();
        await ready('completed');
        expect(download).toHaveBeenCalledTimes(2);
        expect(create).toHaveBeenCalledTimes(1);
      } finally {
        timer.mockRestore();
      }
    },
  );

  it.each([
    [undefined, false],
    [401, false],
    [403, false],
    [undefined, true],
    [401, true],
  ] as const)(
    'finishes local registration when frame authorization fails (%s, restore during publication: %s)',
    async (status, restoreEarly) => {
      acceleratePoll();
      const download = failVideoRegistrationTwice();
      if (restoreEarly)
        publish.mockImplementationOnce(async () => {
          vi.stubEnv('TEST_VIDEO_KEY', 'test-secret');
          manager.resumePaused();
          return 'artifact-video';
        });
      download.mockImplementationOnce(async () => {
        if (status)
          vi.mocked(getVideoTask).mockRejectedValueOnce(
            new VideoHttpError(status),
          );
        else vi.stubEnv('TEST_VIDEO_KEY', '');
        throw new Error('timeout');
      });
      await start(true);
      if (!restoreEarly) {
        await ready('paused');
        expect(publish).toHaveBeenCalledTimes(3);
        expect(manager.list()[0]).toMatchObject({
          active: false,
          outputs: [{ state: 'registered' }, { state: 'pending' }],
        });
        expect(getVideoTask).toHaveBeenCalledTimes(status ? 2 : 1);
        vi.stubEnv('TEST_VIDEO_KEY', 'test-secret');
        manager.resumePaused();
      }
      await ready('completed');
      expect(download.mock.calls.map((call) => call[3])).toEqual([
        'video',
        'lastFrame',
        'lastFrame',
      ]);
      expect(create).toHaveBeenCalledTimes(1);
    },
  );

  it('keeps saved video registration retryable after the pending frame expires', async () => {
    const download = failVideoRegistrationTwice().mockRejectedValueOnce(
      new Error('offline'),
    );
    vi.mocked(getVideoTask)
      .mockImplementationOnce(vi.mocked(getVideoTask).getMockImplementation()!)
      .mockRejectedValueOnce(new VideoHttpError(410));
    const job = await start(true);
    const file = record(job.taskId);
    await resumeAtRetry(file);
    await resumeAtRetry(file);
    await ready('partial');
    expect(manager.list()[0]?.outputs.map((o) => o.state)).toEqual([
      'registered',
      'unavailable',
    ]);
    expect(notify).toHaveBeenCalledExactlyOnceWith(
      expect.anything(),
      'partial',
      expect.stringContaining('.mp4'),
      job.taskId + ':partial',
    );
    expect(download).toHaveBeenCalledTimes(2);
    expect(getVideoTask).toHaveBeenCalledTimes(2);
    expect(create).toHaveBeenCalledTimes(1);
  });

  it('pauses across subscription account changes and resumes only for the original login', async () => {
    const subscribed: VideoGenerationConfig = {
      model: route.model,
      subscriptionIdentity: 'first-login',
      videoProtocol: 'dashscope-video',
      baseUrl: 'https://api.qwen.ai/api/v1',
    };
    const resolve = vi.mocked(config.resolveVideoGenerationModel);
    resolve.mockReturnValue(subscribed);
    const job = await manager.submit(
      { operation: 'text', prompt: 'private' },
      subscribed,
      'turn1',
      'call1',
      create,
    );
    manager.dispose();
    resolve.mockReturnValue({
      ...subscribed,
      subscriptionIdentity: 'second-login',
    });
    resume();
    await ready('paused');
    expect(getVideoTask).not.toHaveBeenCalled();
    expect(await readFile(record(job.taskId), 'utf8')).not.toMatch(
      /first-login|second-login/,
    );
    resolve.mockReturnValue(subscribed);
    manager.resumePaused();
    await ready('completed');
    expect(create).toHaveBeenCalledTimes(1);
  });
  it('deduplicates creates and publishes two independent outputs to the original turn', async () => {
    const updates: string[] = [];
    manager.subscribe(() => updates.push(JSON.stringify(manager.list())));
    const job = await start(true);
    expect(job.phase).toBe('queued');
    expect(job.active).toBe(true);
    expect((await start(true)).taskId).toBe(job.taskId);
    expect(create).toHaveBeenCalledTimes(1);
    await ready('completed');
    await vi.waitFor(() => expect(notify).toHaveBeenCalledTimes(1));
    expect(updates).not.toHaveLength(0);
    expect(updates.every((value, index) => value !== updates[index - 1])).toBe(
      true,
    );
    expect(publish.mock.calls.map(([i]) => i.metadata.role)).toEqual([
      'video',
      'lastFrame',
    ]);
    for (const [item] of publish.mock.calls) {
      expect(item).toMatchObject({
        sessionId: 'origin',
        turnId: 'turn1',
        toolCallId: 'call1',
      });
      expect(await readFile(path.join(dir, item.workspacePath))).toEqual(
        item.metadata.role === 'lastFrame' ? frame : bytes,
      );
    }
    const data = await readFile(record(job.taskId), 'utf8');
    expect(data).not.toMatch(/test-secret|private|sig=/);
    expect(notify.mock.calls[0]?.[2]).toBe(
      [
        `Video task ${job.taskId} completed.`,
        `Video file: \`generated-videos/${job.taskId}.mp4\``,
        `Last frame: \`generated-videos/${job.taskId}-last-frame.jpg\``,
      ].join('\n'),
    );
    expect(await readdir(path.join(dir, 'generated-videos'))).toHaveLength(2);
  });
  it('resumes by remote ID, preserving an unrelated destination', async () => {
    const job = await start();
    manager.dispose();
    await mkdir(path.join(dir, 'generated-videos'));
    const original = path.join(dir, 'generated-videos', job.taskId + '.mp4');
    await writeFile(original, 'user file');
    resume();
    await ready('completed');
    expect(getVideoTask).toHaveBeenCalledWith(
      expect.objectContaining({ model: 'studio-alias' }),
      'remote-id',
      expect.any(AbortSignal),
    );
    expect(create).toHaveBeenCalledTimes(1);
    expect(await readFile(original, 'utf8')).toBe('user file');
    expect(publish.mock.calls[0]?.[0].workspacePath).not.toBe(
      'generated-videos/' + job.taskId + '.mp4',
    );
    const saved = path.join(dir, publish.mock.calls[0]![0].workspacePath);
    resume();
    await ready('completed');
    expect(await readFile(saved)).toEqual(bytes);
  });
  it.each([
    new VideoUploadError(),
    new VideoHttpError(422),
    new Error('lost response'),
  ])('does not replay a foreground failure on restart (%s)', async (error) => {
    create.mockRejectedValueOnce(error);
    const job = await start();
    expect(job.active).toBe(false);
    resume();
    await ready(job.phase);
    expect(notify).not.toHaveBeenCalled();
    expect(create).toHaveBeenCalledTimes(1);
  });
  it('reports an interrupted submission only once, without resubmitting', async () => {
    const job = await start();
    manager.dispose();
    const file = record(job.taskId);
    const stored = JSON.parse(await readFile(file, 'utf8'));
    delete stored.remoteTaskId;
    stored.phase = 'submitting';
    await writeFile(file, JSON.stringify(stored));
    resume();
    await ready('submission_unknown');
    expect(JSON.parse(await readFile(file, 'utf8')).notified).toBe('failed');
    resume();
    await ready('submission_unknown');
    expect(notify).toHaveBeenCalledTimes(1);
    expect(create).toHaveBeenCalledTimes(1);
    expect(getVideoTask).not.toHaveBeenCalled();
  });
  it.each([false, true])(
    'bounds registration retries without losing saved files or blocking frame retry (failed frame: %s)',
    async (withFrame) => {
      publish.mockRejectedValue(new Error('store unavailable'));
      if (withFrame) {
        const download = vi
          .mocked(downloadVideoOutput)
          .getMockImplementation()!;
        vi.mocked(downloadVideoOutput).mockImplementationOnce(download);
        for (let i = 0; i < 3; i++)
          vi.mocked(downloadVideoOutput).mockRejectedValueOnce(
            new Error('timeout'),
          );
      }
      const job = await start(withFrame);
      const file = record(job.taskId);
      for (const count of [1, 2]) {
        await resumeAtRetry(file, count);
      }
      await ready('paused');
      expect(manager.list()[0]).toMatchObject({
        active: false,
        canRetry: withFrame,
      });
      expect(manager.list()[0]?.outputs[0]).toMatchObject({
        state: 'saved',
        workspacePath: expect.stringContaining('.mp4'),
      });
      expect(publish).toHaveBeenCalledTimes(3);
      expect(JSON.parse(await readFile(file, 'utf8')).retryAt).toBeUndefined();
      publish.mockResolvedValue('registered');
      if (withFrame) await manager.retryDownload(job.taskId);
      else resume();
      await ready('completed');
      expect(create).toHaveBeenCalledTimes(1);
      expect(getVideoTask).toHaveBeenCalledTimes(withFrame ? 4 : 1);
      expect(
        vi
          .mocked(downloadVideoOutput)
          .mock.calls.filter((args) => args[3] === 'video'),
      ).toHaveLength(1);
      expect(publish).toHaveBeenCalledTimes(withFrame ? 5 : 4);
    },
  );
  it.each([
    [
      new TypeError('fetch failed', { cause: { code: 'ENOTFOUND' } }),
      'failed',
      'ENOTFOUND',
    ],
    [
      new DOMException('secret', 'TimeoutError'),
      'submission_unknown',
      'timed out',
    ],
    [new SyntaxError('secret'), 'submission_unknown', 'Invalid JSON'],
    [new VideoHttpError(503), 'submission_unknown', 'HTTP 503'],
  ] as const)(
    'explains submission errors without retrying (%s)',
    async (error, phase, reason) => {
      create.mockRejectedValueOnce(error);
      const result = await start();
      expect(result).toMatchObject({ phase, active: false, outputs: [] });
      expect(result.error).toContain(reason);
      expect(result.error).not.toContain('secret');
      expect(getVideoTask).not.toHaveBeenCalled();
      expect(create).toHaveBeenCalledTimes(1);
    },
  );
  it('records a provider rejection without trying another model or retrying the creation', async () => {
    create.mockRejectedValueOnce(new VideoHttpError(422));
    const result = await start();
    expect(result.phase).toBe('failed');
    expect(result.error).toContain('HTTP 422');
    expect((await start()).phase).toBe('failed');
    expect(create).toHaveBeenCalledTimes(1);
    expect(getVideoTask).not.toHaveBeenCalled();
  });
  it('distinguishes an upload failure from an ambiguous submission', async () => {
    create.mockRejectedValueOnce(new VideoUploadError());
    expect((await start()).phase).toBe('failed');
    expect(getVideoTask).not.toHaveBeenCalled();
  });
  it.each([
    [400, 'failed'],
    [401, 'paused'],
    [410, 'unavailable'],
    [429, 'running'],
    [503, 'running'],
  ] as const)('handles polling HTTP %i as %s', async (status, phase) => {
    vi.mocked(getVideoTask).mockRejectedValueOnce(new VideoHttpError(status));
    await start();
    await ready(phase);
    if (phase === 'failed' || phase === 'unavailable') {
      expect(notify).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ phase }),
        'failed',
        expect.stringContaining(
          phase === 'failed' ? 'failed or was canceled' : 'no longer available',
        ),
        expect.stringMatching(/:failed$/),
      );
    } else expect(notify).not.toHaveBeenCalled();
    expect(downloadVideoOutput).not.toHaveBeenCalled();
    expect(create).toHaveBeenCalledTimes(1);
  });
  it('never retries a lost submission or leaks remote errors', async () => {
    create.mockRejectedValueOnce(new Error('private endpoint'));
    const job = await start();
    expect(job).toMatchObject({
      phase: 'submission_unknown',
      active: false,
      outputs: [],
      error: expect.stringContaining('No provider task ID'),
    });
    expect(job.error).not.toContain('private');
    resume();
    await ready('submission_unknown');
    await expect(manager.retryDownload(job.taskId)).resolves.toBe(false);
    expect(getVideoTask).not.toHaveBeenCalled();
    expect(create).toHaveBeenCalledTimes(1);
  });
  it('pauses when a route changes and never transfers the previous job to another session', async () => {
    const job = await start();
    vi.mocked(config.resolveVideoGenerationModel).mockReturnValue({
      ...route,
      baseUrl: 'https://other.example',
    });
    resume();
    await ready('paused');
    const changed = vi.fn(() => manager.list());
    manager.subscribe(changed);
    session = 'other';
    manager.resume();
    expect(changed).toHaveReturnedWith([]);
    manager.resume();
    expect(changed).toHaveBeenCalledTimes(1);
    await expect(manager.retryDownload(job.taskId)).resolves.toBe(false);
    expect(manager.list()).toEqual([]);
    expect(getVideoTask).not.toHaveBeenCalled();
  });

  it('pauses after three malformed polls and resumes the same remote task', async () => {
    const invalid = new VideoResponseError('Invalid video status response.');
    const poll = vi
      .mocked(getVideoTask)
      .mockRejectedValueOnce(invalid)
      .mockRejectedValueOnce(invalid)
      .mockRejectedValueOnce(invalid);
    const job = await start();
    await resumeAtRetry(record(job.taskId));
    await resumeAtRetry(record(job.taskId));
    await ready('paused');
    expect(manager.list()[0]).toMatchObject({
      active: false,
      error: invalid.message,
    });
    expect(poll).toHaveBeenCalledTimes(3);
    manager.resumePaused();
    await ready('completed');
    expect(poll.mock.calls.map((c) => c[1])).toEqual(
      Array(4).fill('remote-id'),
    );
    expect(create).toHaveBeenCalledTimes(1);
  });
  it('shows quota on rejection and keeps a blocked status lookup resumable', async () => {
    create.mockRejectedValueOnce(new VideoQuotaError());
    expect(await start()).toMatchObject({
      phase: 'failed',
      error: expect.stringContaining('quota'),
    });
    vi.mocked(getVideoTask).mockRejectedValueOnce(new VideoQuotaError());
    const other = await manager.submit(
      { operation: 'text', prompt: 'sky' },
      route,
      'turn2',
      'call2',
      create,
    );
    await vi.waitFor(() =>
      expect(
        manager.list().find((t) => t.taskId === other.taskId),
      ).toMatchObject({
        phase: 'paused',
        active: false,
        error: expect.stringContaining('quota'),
      }),
    );
    expect(getVideoTask).toHaveBeenCalledTimes(1);
  });
  it('retains the registered video and only retries a missing frame', async () => {
    const job = await start(true);
    manager.dispose();
    const file = record(job.taskId);
    const stored = JSON.parse(await readFile(file, 'utf8'));
    stored.outputs[1].attempts = 2;
    await writeFile(file, JSON.stringify(stored));
    const impl = vi.mocked(downloadVideoOutput).getMockImplementation()!;
    vi.mocked(downloadVideoOutput)
      .mockImplementationOnce(impl)
      .mockRejectedValueOnce(new Error('timeout'));
    resume();
    await ready('partial');
    expect(manager.list()[0]?.error).toContain('Video saved');
    await vi.waitFor(async () =>
      expect(JSON.parse(await readFile(file, 'utf8')).notified).toBe('partial'),
    );
    expect(manager.list()[0]?.canRetry).toBe(true);
    const results = await Promise.all([
      manager.retryDownload(job.taskId),
      manager.retryDownload(job.taskId),
    ]);
    expect(results.sort()).toEqual([false, true]);
    await ready('completed');
    await vi.waitFor(async () =>
      expect(JSON.parse(await readFile(file, 'utf8')).notified).toBe(
        'completed',
      ),
    );
    expect(vi.mocked(downloadVideoOutput).mock.calls.map((a) => a[3])).toEqual([
      'video',
      'lastFrame',
      'lastFrame',
    ]);
    expect(create).toHaveBeenCalledTimes(1);
    expect(publish).toHaveBeenCalledTimes(2);
    expect(notify.mock.calls.map((c) => c[1])).toEqual([
      'partial',
      'completed',
    ]);
  });
  it('recovers saved files after publication failure without refetching bytes', async () => {
    publish.mockRejectedValueOnce(new Error('lost receipt'));
    const job = await start();
    await resumeAtRetry(record(job.taskId));
    await ready('completed');
    expect(downloadVideoOutput).toHaveBeenCalledTimes(1);
    expect(publish).toHaveBeenCalledTimes(2);
  });
  it('blocks an output directory symlink', async () => {
    const other = await mkdtemp(path.join(tmpdir(), 'video-other-'));
    try {
      await symlink(other, path.join(dir, 'generated-videos'), 'junction');
      const job = await start();
      await vi.waitFor(async () =>
        expect(
          JSON.parse(await readFile(record(job.taskId), 'utf8')).outputs[0]
            .attempts,
        ).toBe(1),
      );
      expect(await readdir(other)).toEqual([]);
      expect(downloadVideoOutput).not.toHaveBeenCalled();
    } finally {
      await rm(other, { recursive: true, force: true });
    }
  });
});
