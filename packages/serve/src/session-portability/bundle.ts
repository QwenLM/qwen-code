/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash } from 'node:crypto';
import fs from 'node:fs';
import type { Readable } from 'node:stream';
import { lstat, readFile } from 'node:fs/promises';
import { basename, dirname } from 'node:path';
import {
  readSessionTitleSidecar,
  sessionTitleSidecarPath,
} from '@qwen-code/qwen-code-core/services/session-title-sidecar.js';
import { z } from 'zod';
import yazl from 'yazl';
import { preparePortableSession } from '@qwen-code/qwen-code-core/services/portable-session.js';
import { SessionMoveError } from '@qwen-code/qwen-code-core/services/sessionService.js';
import {
  hasSessionWriterFence,
  SessionWriterConflictError,
} from '@qwen-code/qwen-code-core/services/session-writer-lease.js';
import { createWorkspaceRuntimeSessionService } from '../workspace-runtime-storage.js';
import type { WorkspaceRuntime } from '../workspace-registry.js';
import { stageArtifacts } from './export-files.js';
import { sessionLiveOnBridge } from '../server/session-archive.js';
import {
  bookmarkFeature,
  bookmarksMatchVersion,
  readPortableBookmarks,
} from './portable-bookmarks.js';

const MiB = 1024 * 1024;
export const bundleLimits = {
  maxSessionBundleBytes: 512 * MiB,
  maxSessionHistoryBytes: 160 * MiB,
  maxSessionBundleManifestBytes: 4 * MiB,
  maxSessionBundleArtifacts: 500,
};

export class PortabilityError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

export function check(
  condition: unknown,
  code = 'invalid_session_bundle',
  message = 'Invalid or incompatible session history.',
  status = 422,
): asserts condition {
  if (!condition) throw new PortabilityError(status, code, message);
}

export const sessionIdSchema = z
  .string()
  .regex(
    /^[a-f0-9]{8}-[a-f0-9]{4}-[1-5][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i,
  );
export const sha = (input: Buffer | string) =>
  createHash('sha256').update(input).digest('hex');

export interface SessionPortabilityPolicy {
  /** A host that only supports history redaction cannot opt into file access. */
  canExportArtifact?(input: {
    workspaceId: string;
    sessionId: string;
    artifactId: string;
    relativePath: string;
  }): Promise<boolean>;
  redactHistory(input: {
    workspaceId: string;
    sessionId: string;
    jsonl: string;
  }): Promise<string>;
}

// Session history can outlive its workspace directory.
export function directoryIdentity({ workspaceCwd }: WorkspaceRuntime) {
  try {
    if (fs.realpathSync.native(workspaceCwd) !== workspaceCwd) return undefined;
    const info = fs.statSync(workspaceCwd, { bigint: true });
    if (info.isDirectory() && info.ino && info.birthtimeNs > 0n)
      return [info.dev, info.ino, info.birthtimeNs].join(':');
  } catch {
    return undefined;
  }
  return undefined;
}

export interface PortableContext {
  runtime: WorkspaceRuntime;
  assertCurrent: () => void;
  policy?: SessionPortabilityPolicy;
}

export async function exportHistory(
  ctx: PortableContext,
  sessionId: string,
  stage?: string,
) {
  return (await prepareSessionBundle(ctx, sessionId, stage)).stream;
}

export function readMoveTitle(
  transcript: string,
  code: 'source_changed' | 'target_changed' = 'source_changed',
) {
  const file = sessionTitleSidecarPath(
    dirname(transcript),
    basename(transcript, '.jsonl'),
  );
  const info = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!info) return;
  const title = info.isFile() && readSessionTitleSidecar(file);
  check(title, code, 'Could not verify the session title.', 409);
  if (title.source === 'prompt') return;
  const payload = { customTitle: title.displayName, titleSource: title.source };
  return { payload, version: sha(JSON.stringify(payload)) };
}

export function moveTitleMatches(transcript: string, version?: string) {
  try {
    return readMoveTitle(transcript)?.version === version;
  } catch {
    return false;
  }
}

export async function prepareSessionBundle(
  ctx: PortableContext,
  sessionId: string,
  stage?: string,
  transferTime?: Date,
  move = false,
  assertMoveReady?: () => Promise<void>,
) {
  const { runtime, assertCurrent, policy } = ctx;
  const service = createWorkspaceRuntimeSessionService(runtime);
  assertCurrent();
  check(
    (await service.getSessionLocation(sessionId)) === 'active',
    'session_not_found',
    'An active local session is required.',
    404,
  );
  try {
    await service.assertSessionMoveSupported(sessionId, service);
  } catch (error) {
    if (error instanceof SessionMoveError)
      throw new PortabilityError(
        409,
        'session_' + error.reason,
        `Cannot transfer this session (${error.reason}).`,
      );
    throw error;
  }
  const { bridge } = runtime;
  const assertIdle = () => {
    const summary = bridge.getSessionSummary(sessionId);
    check(
      (transferTime
        ? summary.activeWorkState === 'idle'
        : summary.activeWorkState !== 'active') &&
        !summary.hasActivePrompt &&
        !summary.pendingPromptCount &&
        !summary.hasRunningBackgroundTasks &&
        !summary.parentSessionId,
      'session_busy',
      'Wait until the session is idle.',
      409,
    );
  };
  // Taking a writer lease here would permanently stop a legacy recorder
  // that appends while we are reading the session.
  const assertNoWriter = async () => {
    if (await hasSessionWriterFence(runtime.sessionRuntimeBaseDir, sessionId))
      throw new SessionWriterConflictError();
  };
  const live = sessionLiveOnBridge(bridge, sessionId);
  if (live) {
    assertIdle();
    if (bridge.flushSessionTranscript) {
      await bridge.flushSessionTranscript(sessionId);
      assertCurrent();
      assertIdle();
    }
  } else if (transferTime) {
    await assertNoWriter();
  }
  const path = service.getSessionTranscriptPath(sessionId);
  const bookmarks = move ? readPortableBookmarks(path) : undefined;
  const title = move ? readMoveTitle(path) : undefined;
  const before = await lstat(path, { bigint: true });
  check(
    before.isFile() &&
      before.size <= BigInt(bundleLimits.maxSessionHistoryBytes),
    'session_history_too_large',
    'Session history is too large.',
    413,
  );
  await assertMoveReady?.();
  const text = new TextDecoder('utf-8', { fatal: true }).decode(
    await readFile(path),
  );
  const source = preparePortableSession(
    text,
    sessionId,
    undefined,
    title?.payload,
  );
  let history = source;
  if (policy) {
    try {
      const redacted = await policy.redactHistory({
        workspaceId: runtime.workspaceId,
        sessionId,
        jsonl: history.jsonl,
      });
      // Derive every visible field, including the title, from the redacted history.
      history = preparePortableSession(redacted, sessionId);
      // A damaged journal was intentionally omitted from the sanitized JSONL.
      if (source.artifactsIncomplete) history.artifactsIncomplete = true;
    } catch {
      throw new PortabilityError(
        403,
        'redaction_failed',
        'Cannot safely export session.',
      );
    }
  }
  const bytes = Buffer.from(history.jsonl);
  check(
    bytes.length <= bundleLimits.maxSessionHistoryBytes &&
      history.artifacts.length <= bundleLimits.maxSessionBundleArtifacts,
    'session_bundle_too_large',
    'Session bundle limit exceeded.',
    413,
  );
  const { artifacts, files, artifactMode } = await stageArtifacts(
    ctx,
    sessionId,
    source.registeredArtifacts,
    history,
    live,
    stage,
    bundleLimits.maxSessionBundleBytes - bytes.length,
  );
  if (transferTime && stage) {
    check(
      artifactMode === 'complete' &&
        history.artifacts.length === source.artifacts.length,
      'incomplete_transfer',
      'Every session file must be available for transfer.',
      409,
    );
  }
  const manifest = Buffer.from(
    JSON.stringify({
      format: 'qwen-session',
      version: 1,
      sourceSessionId: sessionId,
      title: history.title,
      exportedAt: (transferTime ?? new Date()).toISOString(),
      transcript: { sizeBytes: bytes.length, digest: sha(bytes) },
      artifactMode,
      artifacts,
      ...(history.artifactsIncomplete && { artifactsIncomplete: true }),
      ...(bookmarks?.version && {
        requiredFeatures: [bookmarkFeature],
        bookmarks: bookmarks.bookmarks,
      }),
    }),
  );
  check(
    manifest.length <= bundleLimits.maxSessionBundleManifestBytes &&
      // Stored entries have one local header, one central header and two copies of the name.
      bytes.length +
        manifest.length +
        512 +
        files.reduce(
          (size, f) =>
            size + f.sizeBytes + 128 + 2 * Buffer.byteLength(f.entry),
          0,
        ) <=
        bundleLimits.maxSessionBundleBytes,
    'session_bundle_too_large',
    'Session bundle limit exceeded.',
    413,
  );
  const assertUnchanged = async () => {
    if (stage || transferTime) {
      const current = sessionLiveOnBridge(bridge, sessionId);
      check(
        !transferTime || current === live,
        'session_changed',
        'Session changed while exporting.',
        409,
      );
      if (current) assertIdle();
      else if (transferTime) await assertNoWriter();
    }
    const after = await lstat(path, { bigint: true });
    check(
      before.dev === after.dev &&
        before.ino === after.ino &&
        before.birthtimeNs === after.birthtimeNs &&
        before.size === after.size &&
        before.ctimeNs === after.ctimeNs &&
        before.mtimeNs === after.mtimeNs,
      'session_changed',
      'Session changed while exporting.',
      409,
    );
    check(
      !move ||
        (bookmarksMatchVersion(path, bookmarks?.version) &&
          moveTitleMatches(path, title?.version)),
      'source_changed',
      'Session title or bookmarks changed while exporting.',
      409,
    );
    assertCurrent();
  };
  await assertUnchanged();
  // The SDK can preview the first stored entry without downloading the transcript.
  const zip = new yazl.ZipFile();
  // A retry rebuilds the same package instead of keeping a second copy on disk.
  const entry = {
    compress: false,
    mode: 0o100600,
    // DOS timestamps use local time. A clock-zone change must not change a retry's ZIP.
    ...(transferTime && {
      mtime: new Date(2000, 0, 1, 12),
      forceDosTimestamp: true,
    }),
  };
  zip.addBuffer(manifest, 'manifest.json', entry);
  zip.addBuffer(bytes, 'session.jsonl', entry);
  const output = zip.outputStream as Readable;
  // yazl pipes one entry at a time. Closing the ZIP alone leaves the
  // current reader paused with the staged file still open.
  let reader: fs.ReadStream | undefined;
  output.once('close', () => reader?.destroy());
  zip.on('error', (error: Error) => output.destroy(error));
  for (const file of files) {
    zip.addReadStreamLazy(
      file.entry,
      { ...entry, size: file.sizeBytes },
      (start) => {
        if (output.destroyed) return;
        reader = fs.createReadStream(file.path);
        reader.on('error', (error) => output.destroy(error));
        start(null, reader);
      },
    );
  }
  zip.end();
  return {
    stream: output,
    artifacts,
    origins: files.map((file) => file.origin),
    assertUnchanged,
    transcriptStat: before,
    sourceVersion: transferTime ? sha(text) : undefined,
    bookmarkVersion: bookmarks?.version,
    titleVersion: title?.version,
  };
}
