/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import {
  link,
  lstat,
  mkdir,
  mkdtemp,
  open,
  readdir,
  readFile,
  rm,
} from 'node:fs/promises';
import { isDeepStrictEqual } from 'node:util';
import lockfile from 'proper-lockfile';
import type { Config } from '../config/config.js';
import { Storage } from '../config/storage.js';
import { ideContextStore } from '../ide/ideContext.js';
import type { VideoGenerationConfig } from '../models/video-generation-capability.js';
import { isVideoRemoteId } from '../qwen/subscription-request.js';
import { hashFileSha256, sniffMediaType } from '../omni/recognition.js';
import { atomicWriteFile } from '../utils/atomicFileWrite.js';
import {
  authorizeVideoRoute,
  getVideoTask,
  downloadVideoOutput,
  VideoResponseError,
  VideoQuotaError,
  VideoHttpError,
  VideoUploadError,
  type VideoRoute,
  type VideoStatus,
  type VideoGenParams,
} from './video-generation-service.js';

export type VideoOutputRole = 'video' | 'lastFrame';
export interface VideoTaskSnapshot {
  taskId: string;
  toolCallId: string;
  sessionId: string;
  operation: string;
  createdAt: number;
  phase:
    | 'submitting'
    | 'submission_unknown'
    | 'queued'
    | 'running'
    | 'downloading'
    | 'download_failed'
    | 'publishing'
    | 'partial'
    | 'completed'
    | 'failed'
    | 'unavailable'
    | 'paused';
  error?: string;
  active: boolean;
  canRetry: boolean;
  outputs: Array<{
    role: VideoOutputRole;
    state:
      | 'pending'
      | 'saved'
      | 'registered'
      | 'download_failed'
      | 'unavailable';
    workspacePath?: string;
  }>;
}
export interface VideoArtifact {
  sessionId: string;
  turnId: string;
  toolCallId: string;
  workspacePath: string;
  mimeType: string;
  sizeBytes: number;
  metadata: { taskId: string; role: VideoOutputRole };
}
export interface VideoTaskHost {
  publish(input: VideoArtifact): Promise<string>;
  notify(
    task: VideoTaskSnapshot,
    event: 'completed' | 'partial' | 'failed',
    message: string,
    notificationId: string,
  ): Promise<void>;
  resolveAttachment?(
    sessionId: string,
    ref: string,
  ): Promise<string | undefined>;
  changed?(): void;
}

type Output = VideoTaskSnapshot['outputs'][number] & {
  workspacePath: string;
  digest?: string;
  attempts?: number;
};
type JobEvent = Parameters<VideoTaskHost['notify']>[1];
interface Job
  extends Omit<VideoTaskSnapshot, 'outputs' | 'active' | 'canRetry'> {
  phase: Exclude<VideoTaskSnapshot['phase'], 'partial'>;
  v: 1;
  turnId: string;
  workspace: string;
  routeKey: string;
  selector: string;
  remoteTaskId?: string;
  outputs: Output[];
  notified?: JobEvent;
  downloadRound?: number;
  failures?: number;
  invalidResponses?: number;
  retryAt?: number;
}

const hash = (value: string) =>
  createHash('sha256').update(value).digest('hex');
const idPattern = /^vid_[a-f0-9]{32}$/;
const routeKey = (route: VideoGenerationConfig) =>
  hash(
    JSON.stringify([
      route.videoProtocol,
      route.model,
      route.baseUrl,
      route.apiKeyEnv,
      ...(route.subscriptionIdentity !== undefined
        ? [route.subscriptionIdentity]
        : []),
    ]),
  );
const unknown =
  'Submission unconfirmed. No provider task ID was received. Background tracking is inactive. Do not resubmit before checking the provider.';
const pollInterval = 15_000;
const maxAttempts = 3;

function authorizationFailed(error: unknown) {
  return error instanceof VideoHttpError && [401, 403].includes(error.status);
}

function canRetryDownload(job: Job) {
  return (
    job.phase === 'download_failed' ||
    (job.phase === 'paused' &&
      job.outputs.some((o) => o.state === 'download_failed'))
  );
}

export function videoOutputSummary(outputs: VideoTaskSnapshot['outputs']) {
  return outputs.map((o) => {
    const label = o.role === 'video' ? 'Video file' : 'Last frame';
    const value =
      o.state === 'registered' && o.workspacePath
        ? `\`${o.workspacePath}\``
        : 'unavailable';
    return `${label}: ${value}`;
  });
}

function snapshot(job: Job): VideoTaskSnapshot {
  const { taskId, toolCallId, sessionId, createdAt, operation, phase, error } =
    job;
  return {
    taskId,
    toolCallId,
    sessionId,
    createdAt,
    operation,
    phase:
      ['download_failed', 'unavailable', 'failed'].includes(phase) &&
      job.outputs.some((o) => o.state === 'registered')
        ? 'partial'
        : phase,
    error,
    active: [
      'submitting',
      'queued',
      'running',
      'downloading',
      'publishing',
    ].includes(phase),
    canRetry: canRetryDownload(job),
    outputs: (phase === 'submission_unknown' ||
    (phase === 'failed' && !job.remoteTaskId)
      ? []
      : job.outputs
    ).map(({ role, state, workspacePath }) => ({
      role,
      state,
      ...(['registered', 'saved'].includes(state) ? { workspacePath } : {}),
    })),
  };
}

function outputPath(
  id: string,
  role: VideoOutputRole,
  format: string,
  suffix = '',
) {
  return (
    'generated-videos/' +
    id +
    suffix +
    (role === 'video' ? '.' + format : '-last-frame.jpg')
  );
}

function isValidJob(job: Job, id: string, session: string, workspace: string) {
  return (
    job?.v === 1 &&
    job.taskId === id &&
    job.sessionId === session &&
    job.workspace === workspace &&
    typeof job.turnId === 'string' &&
    typeof job.toolCallId === 'string' &&
    typeof job.selector === 'string' &&
    (!job.remoteTaskId || isVideoRemoteId(job.remoteTaskId)) &&
    Array.isArray(job.outputs) &&
    job.outputs.length >= 1 &&
    job.outputs.length <= 2 &&
    job.outputs.every(
      (o, i) =>
        o.role === (i ? 'lastFrame' : 'video') &&
        typeof o.workspacePath === 'string' &&
        new RegExp(
          '^generated-videos/' +
            id +
            '(-[0-9a-f]{8})?' +
            (i ? '-last-frame\\.jpg' : '\\.(mp4|mov)') +
            '$',
        ).test(o.workspacePath),
    )
  );
}

export class VideoTrackingError extends Error {}

export class VideoTaskManager {
  private host?: VideoTaskHost;
  private unsubscribeTrust?: () => void;
  private controller = new AbortController();
  private readonly jobs = new Map<string, VideoTaskSnapshot>();
  private readonly remotePauses = new Map<string, string>();
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();

  constructor(
    private readonly config: Config,
    private readonly onHostChange?: () => void,
  ) {}

  setHost(host: VideoTaskHost) {
    this.host = host;
    this.unsubscribeTrust?.();
    let allowed = this.config.canRunVideoTasks();
    this.unsubscribeTrust = ideContextStore.subscribe(() => {
      const next = this.config.canRunVideoTasks();
      if (allowed === next) return;
      allowed = next;
      this.resume();
      this.onHostChange?.();
    });
    this.resume();
    this.onHostChange?.();
    return () => {
      if (this.host !== host) return;
      this.dispose();
      this.onHostChange?.();
    };
  }

  hasHost() {
    return this.host !== undefined;
  }

  resolveAttachment(ref: string) {
    return this.host?.resolveAttachment?.(this.config.getSessionId(), ref);
  }

  private directory() {
    return path.join(
      this.config.storage.getProjectDir(),
      'video-tasks',
      Storage.sanitizePlanSessionId(this.config.getSessionId()),
    );
  }

  list() {
    return [...this.jobs.values()];
  }

  private reset() {
    this.controller.abort();
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
    this.remotePauses.clear();
    if (this.jobs.size) {
      this.jobs.clear();
      this.changed();
    }
  }

  dispose() {
    this.unsubscribeTrust?.();
    this.unsubscribeTrust = undefined;
    this.reset();
    this.host = undefined;
  }

  resume() {
    this.reset();
    this.controller = new AbortController();
    if (!this.host || !this.config.canRunVideoTasks()) return;
    const { signal } = this.controller;
    void readdir(this.directory())
      .then((names) => {
        if (signal.aborted) return;
        for (const name of names) {
          if (name.endsWith('.json') && idPattern.test(name.slice(0, -5)))
            this.schedule(name.slice(0, -5), 0);
        }
      })
      .catch(() => {
        /* A new session has no job directory. */
      });
  }

  resumePaused() {
    // A credential refresh can arrive while local registration is still retrying.
    this.remotePauses.clear();
    for (const job of this.jobs.values())
      if (job.phase === 'paused') this.schedule(job.taskId, 0);
  }

  private update(job: Job) {
    const next = snapshot(job);
    if (isDeepStrictEqual(this.jobs.get(job.taskId), next)) return;
    this.jobs.set(job.taskId, next);
    this.changed();
  }

  private schedule(id: string, ms: number, attempt = 1) {
    clearTimeout(this.timers.get(id));
    const timer = setTimeout(() => {
      this.timers.delete(id);
      const signal = this.controller.signal;
      void this.withJob(id, async (job, save) => {
        if (!job) throw new Error('Missing video task record.');
        this.update(job);
        if (job.phase === 'submitting') {
          job.phase = 'submission_unknown';
          job.error = unknown;
          await save(job);
        }
        await this.advance(job, save, signal);
      }).catch(() => {
        if (signal.aborted) return;
        if (attempt < maxAttempts && this.config.canRunVideoTasks())
          return this.schedule(id, pollInterval, attempt + 1);
        // Storage may be inaccessible. Keep the durable job intact for resume.
        const task = this.jobs.get(id);
        if (task?.active) {
          this.jobs.set(id, {
            ...task,
            active: false,
            phase: 'paused',
            error: 'Video task tracking paused. Reopen this session to retry.',
          });
          this.changed();
        }
      });
    }, ms);
    timer.unref();
    this.timers.set(id, timer);
  }

  private async withJob<T>(
    id: string,
    run: (
      job: Job | undefined,
      save: (job: Job) => Promise<void>,
    ) => Promise<T>,
  ) {
    const { signal } = this.controller;
    const session = this.config.getSessionId();
    const workspace = this.config.getTargetDir();
    const dir = this.directory();
    if (!idPattern.test(id) || !this.host || !this.config.canRunVideoTasks())
      throw new Error('Video task tracking unavailable.');
    Storage.assertPathWithinDirectory(
      dir,
      this.config.storage.getProjectDir(),
      'Invalid video job directory.',
    );
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const file = path.join(dir, id + '.json');
    let compromised = false;
    const release = await lockfile.lock(file, {
      realpath: false,
      onCompromised: () => {
        compromised = true;
      },
    });
    const check = () => {
      signal.throwIfAborted();
      if (
        compromised ||
        session !== this.config.getSessionId() ||
        workspace !== this.config.getTargetDir() ||
        !this.config.canRunVideoTasks()
      )
        throw new Error('Inactive video job owner.');
    };
    try {
      check();
      await this.config.assertCanStartTurn();
      const stat = await lstat(file).catch((e: NodeJS.ErrnoException) => {
        if (e.code !== 'ENOENT') throw e;
        return undefined;
      });
      let job: Job | undefined;
      if (stat) {
        if (!stat.isFile()) throw new Error('Invalid existing task record.');
        job = JSON.parse(await readFile(file, 'utf8')) as Job;
        if (!isValidJob(job, id, session, workspace))
          throw new Error('Invalid existing task record.');
      }
      check();
      const save = async (value: Job) => {
        check();
        await atomicWriteFile(file, JSON.stringify(value), {
          mode: 0o600,
          noFollow: true,
        });
        check();
        this.update(value);
      };
      return await run(job, save);
    } finally {
      await release().catch(() => {});
    }
  }

  async submit(
    p: VideoGenParams,
    route: VideoGenerationConfig,
    turnId: string,
    toolCallId: string,
    create: (signal: AbortSignal) => Promise<string>,
  ) {
    const sessionId = this.config.getSessionId();
    const taskId =
      'vid_' +
      hash(JSON.stringify([sessionId, turnId, toolCallId])).slice(0, 32);
    const selector = this.config.getVideoModelSetting();
    if (!selector) throw new Error('No video model selected.');
    const signal = this.controller.signal;
    const result = await this.withJob(taskId, async (existing, save) => {
      const tracked = this.jobs.get(taskId);
      if (existing?.phase === 'submitting' && tracked && !tracked.active)
        return tracked;
      if (existing) return snapshot(existing);
      const outputs: Output[] = [
        {
          role: 'video',
          state: 'pending',
          workspacePath: outputPath(taskId, 'video', p.format ?? 'mp4'),
        },
      ];
      if (p.returnLastFrame)
        outputs.push({
          role: 'lastFrame',
          state: 'pending',
          workspacePath: outputPath(taskId, 'lastFrame', 'jpg'),
        });
      const job: Job = {
        v: 1,
        taskId,
        sessionId,
        toolCallId,
        turnId,
        workspace: this.config.getTargetDir(),
        operation: p.operation,
        selector,
        routeKey: routeKey(route),
        phase: 'submitting',
        createdAt: Date.now(),
        outputs,
      };
      await save(job);
      try {
        job.remoteTaskId = await create(signal);
        job.phase = 'queued';
      } catch (e) {
        const cause = e instanceof Error ? e.cause : undefined;
        const dns =
          cause &&
          typeof cause === 'object' &&
          'code' in cause &&
          (cause.code === 'ENOTFOUND' || cause.code === 'EAI_AGAIN');
        const rejected =
          e instanceof VideoUploadError ||
          e instanceof VideoQuotaError ||
          (e instanceof VideoHttpError &&
            e.status >= 400 &&
            e.status < 500 &&
            e.status !== 408);
        job.phase = rejected || dns ? 'failed' : 'submission_unknown';
        if (dns) {
          job.error = `DNS lookup failed (${cause.code}). Check the Base URL and network connection.`;
        } else if (rejected) {
          job.error = e.message;
        } else {
          const reason =
            e instanceof VideoHttpError || e instanceof VideoResponseError
              ? e.message
              : e instanceof SyntaxError
                ? 'Invalid JSON response. Check the Base URL and video protocol.'
                : e instanceof Error && e.name === 'TimeoutError'
                  ? 'Video submission timed out.'
                  : '';
          job.error = reason ? reason + ' ' + unknown : unknown;
        }
        // The foreground tool delivers this failure. A crash in 'submitting' still needs a notification.
        job.notified = 'failed';
      }
      try {
        await save(job);
      } catch {
        if (job.remoteTaskId) {
          job.phase = 'submission_unknown';
          job.error = `Remote task ${job.remoteTaskId} submitted. Local tracking failed. Do not resubmit.`;
        }
        if (!signal.aborted) this.update(job);
        throw new VideoTrackingError(job.error);
      }
      return snapshot(job);
    });
    if (!signal.aborted && result.phase === 'queued') this.schedule(taskId, 50);
    return result;
  }

  async retryDownload(id: string): Promise<boolean> {
    const accepted = await this.withJob(id, async (job, save) => {
      if (!job || !canRetryDownload(job)) return false;
      for (const o of job.outputs) {
        if (o.state === 'download_failed') o.state = 'pending';
        delete o.attempts;
      }
      job.phase = 'downloading';
      job.downloadRound = (job.downloadRound ?? 0) + 1;
      delete job.notified;
      delete job.error;
      delete job.retryAt;
      await save(job);
      return true;
    }).catch((error: unknown) => {
      if (error instanceof Error && 'code' in error && error.code === 'ELOCKED')
        return false;
      throw error;
    });
    if (accepted) this.schedule(id, 0);
    return accepted;
  }

  private async advance(
    job: Job,
    save: (job: Job) => Promise<void>,
    signal: AbortSignal,
  ) {
    if (
      [
        'completed',
        'failed',
        'unavailable',
        'download_failed',
        'submission_unknown',
      ].includes(job.phase) &&
      !job.outputs.some((o) => o.state === 'saved')
    ) {
      await this.notify(job, save, signal);
      return;
    }
    if (!job.remoteTaskId) return;
    if (job.retryAt && job.retryAt > Date.now()) {
      this.schedule(job.taskId, job.retryAt - Date.now());
      return;
    }
    delete job.retryAt;
    const wait = async (ms: number) => {
      job.retryAt = Date.now() + ms;
      await save(job);
      this.schedule(job.taskId, ms);
    };
    const finish = async () => {
      await save(job);
      await this.notify(job, save, signal);
    };
    const resuming = job.phase === 'paused';
    const retryable = (o: Output) =>
      o.state === 'saved' && (o.attempts ?? 0) < maxAttempts;
    for (const o of job.outputs)
      if (retryable(o) || (resuming && o.state === 'saved'))
        await this.publish(job, o, save, signal);
    if (job.outputs.some((o) => o.state === 'pending')) {
      const pauseRemote = (reason: string) => {
        job.error = reason;
        if (job.outputs.some(retryable)) {
          this.remotePauses.set(job.taskId, reason);
          return wait(pollInterval);
        }
        this.remotePauses.delete(job.taskId);
        job.phase = 'paused';
        return save(job);
      };
      const remotePause = this.remotePauses.get(job.taskId);
      if (remotePause) return pauseRemote(remotePause);
      const cfg = this.config.resolveVideoGenerationModel(job.selector);
      const route = authorizeVideoRoute(cfg);
      if (!route || routeKey(route) !== job.routeKey) {
        return pauseRemote(
          'Restore the original video route and credentials to resume.',
        );
      }
      let status: VideoStatus;
      const authError = 'Restore video service authorization to resume.';
      try {
        status = await getVideoTask(route, job.remoteTaskId, signal);
      } catch (err) {
        signal.throwIfAborted();
        if (err instanceof VideoQuotaError)
          return pauseRemote(
            err.message + ' Reopen this session to resume tracking.',
          );
        if (err instanceof VideoResponseError) {
          job.invalidResponses = (job.invalidResponses ?? 0) + 1;
          if (job.invalidResponses >= maxAttempts) {
            delete job.invalidResponses;
            return pauseRemote(err.message);
          }
        } else delete job.invalidResponses;
        if (authorizationFailed(err)) return pauseRemote(authError);
        if (err instanceof VideoHttpError && [404, 410].includes(err.status))
          status = { state: 'unavailable' };
        else if (
          err instanceof VideoHttpError &&
          err.status >= 400 &&
          err.status < 500 &&
          ![408, 429].includes(err.status)
        )
          status = { state: 'failed' };
        else {
          job.failures = (job.failures ?? 0) + 1;
          job.phase = 'running';
          job.error = 'Status temporarily unavailable. Retrying.';
          return wait(Math.min(120_000, 1000 * 2 ** Math.min(job.failures, 7)));
        }
      }
      signal.throwIfAborted();
      delete job.invalidResponses;
      delete job.failures;
      delete job.error;
      if (status.state === 'running') {
        job.phase = 'running';
        return wait(pollInterval);
      }
      if (status.state !== 'ready') {
        job.phase = status.state;
        job.error =
          status.state === 'failed'
            ? (status.error ?? 'Video generation failed or was canceled.')
            : 'Remote video task is no longer available.';
        for (const o of job.outputs)
          if (o.state === 'pending') o.state = 'unavailable';
        if (!job.outputs.some((o) => o.state === 'saved')) return finish();
        // The remote result expired, but local files can still be registered.
        job.phase = 'publishing';
      } else {
        job.phase = 'downloading';
        await save(job);
        for (const output of job.outputs) {
          if (output.state !== 'pending') continue;
          try {
            await this.retrieve(job, output, route, status, save, signal);
          } catch (err) {
            signal.throwIfAborted();
            if (err instanceof VideoQuotaError)
              return pauseRemote(
                err.message + ' Reopen this session to resume downloading.',
              );
            if (authorizationFailed(err)) return pauseRemote(authError);
            output.attempts = (output.attempts ?? 0) + 1;
            if (output.attempts >= maxAttempts)
              output.state = 'download_failed';
            await save(job);
            continue;
          }
          await this.publish(job, output, save, signal);
        }
      }
    }
    if (job.outputs.some((o) => o.state === 'pending' || retryable(o)))
      return wait(pollInterval);
    if (job.outputs.some((o) => o.state === 'saved')) {
      job.phase = 'paused';
      job.error =
        'File saved. Reopen this session to retry artifact registration.';
      return save(job);
    }
    job.phase = job.outputs.every((o) => o.state === 'registered')
      ? 'completed'
      : job.outputs.some((o) => o.state === 'download_failed')
        ? 'download_failed'
        : 'unavailable';
    job.error =
      job.phase === 'completed'
        ? undefined
        : job.outputs[0]?.state === 'registered'
          ? 'Video saved. Last frame unavailable.'
          : job.outputs[1]?.state === 'registered'
            ? 'Last frame saved. Video unavailable.'
            : 'Some generated files could not be downloaded.';
    return finish();
  }

  private async notify(
    job: Job,
    save: (job: Job) => Promise<void>,
    signal: AbortSignal,
  ) {
    const event =
      job.phase === 'completed'
        ? 'completed'
        : job.outputs.some((o) => o.state === 'registered')
          ? 'partial'
          : 'failed';
    if (job.notified === event) return;
    signal.throwIfAborted();
    await this.host!.notify(
      snapshot(job),
      event,
      [
        `Video task ${job.taskId} ${event}.`,
        job.error,
        ...videoOutputSummary(job.outputs),
      ]
        .filter(Boolean)
        .join('\n'),
      `${job.taskId}:${event}${job.downloadRound ? ':' + job.downloadRound : ''}`,
    );
    job.notified = event;
    await save(job);
  }

  private readonly listeners = new Set<() => void>();
  subscribe(listener: () => void) {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }
  private changed() {
    this.host?.changed?.();
    for (const listener of this.listeners) listener();
  }

  private async retrieve(
    job: Job,
    o: Output,
    route: VideoRoute,
    status: Extract<VideoStatus, { state: 'ready' }>,
    save: (job: Job) => Promise<void>,
    signal: AbortSignal,
  ) {
    const dir = path.join(job.workspace, 'generated-videos');
    Storage.assertPathWithinDirectory(
      dir,
      job.workspace,
      'Unsafe output directory.',
    );
    await mkdir(dir, { recursive: true });
    if ((await lstat(dir)).isSymbolicLink())
      throw new Error('Unsafe output directory.');
    if (o.digest && (await this.verifiedFileStat(job, o, signal))) {
      o.state = 'saved';
      delete o.attempts;
      await save(job);
      return;
    }
    const stage = await mkdtemp(path.join(dir, '.pending-'));
    try {
      const part = await downloadVideoOutput(
        route,
        job.remoteTaskId!,
        status,
        o.role,
        stage,
        signal,
      );
      const fd = await open(part, 'r');
      try {
        const data = Buffer.alloc(32);
        const { bytesRead } = await fd.read(data);
        if (
          sniffMediaType(data.subarray(0, bytesRead))?.mimeType !== this.mime(o)
        )
          throw new Error('Unexpected media type.');
      } finally {
        await fd.close();
      }
      o.digest = await hashFileSha256(part, signal);
      for (;;) {
        await save(job);
        signal.throwIfAborted();
        Storage.assertPathWithinDirectory(
          stage,
          job.workspace,
          'Unsafe staging path.',
        );
        try {
          // A hard link commits a complete file without replacing a racing user file.
          await link(part, path.join(job.workspace, o.workspacePath));
          break;
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
          const format = o.workspacePath.endsWith('.mov') ? 'mov' : 'mp4';
          o.workspacePath = outputPath(
            job.taskId,
            o.role,
            format,
            '-' + randomUUID().slice(0, 8),
          );
        }
      }
      o.state = 'saved';
      delete o.attempts;
      await save(job);
    } finally {
      await rm(stage, { recursive: true, force: true });
    }
  }
  private mime(o: Output) {
    return o.role === 'lastFrame'
      ? 'image/jpeg'
      : o.workspacePath.endsWith('.mov')
        ? 'video/quicktime'
        : 'video/mp4';
  }
  private async verifiedFileStat(job: Job, o: Output, signal: AbortSignal) {
    const file = path.join(job.workspace, o.workspacePath);
    Storage.assertPathWithinDirectory(
      file,
      job.workspace,
      'Unsafe video output.',
    );
    const stat = await lstat(file).catch((err: NodeJS.ErrnoException) => {
      if (err.code !== 'ENOENT') throw err;
      return undefined;
    });
    return stat?.isFile() && o.digest === (await hashFileSha256(file, signal))
      ? stat
      : undefined;
  }
  private async publish(
    job: Job,
    o: Output,
    save: (job: Job) => Promise<void>,
    signal: AbortSignal,
  ) {
    job.phase = 'publishing';
    await save(job);
    try {
      const stat = await this.verifiedFileStat(job, o, signal);
      signal.throwIfAborted();
      if (!stat) {
        o.state = 'unavailable';
        job.error = 'Saved output is missing or has changed.';
        return save(job);
      }
      await this.host!.publish({
        sessionId: job.sessionId,
        turnId: job.turnId,
        toolCallId: job.toolCallId,
        workspacePath: o.workspacePath,
        mimeType: this.mime(o),
        sizeBytes: stat.size,
        metadata: { taskId: job.taskId, role: o.role },
      });
      o.state = 'registered';
    } catch {
      signal.throwIfAborted();
      o.attempts = (o.attempts ?? 0) + 1;
      job.error = 'File saved. Retrying artifact registration.';
    }
    await save(job);
  }
}
