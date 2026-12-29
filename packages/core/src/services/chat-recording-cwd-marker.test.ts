/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { syncSessionCwdMarker } from './chat-recording-cwd-marker.js';
import {
  readSessionCwdSidecar,
  sessionCwdSidecarPath,
  writeSessionCwdSidecar,
} from './session-cwd-sidecar.js';

describe('syncSessionCwdMarker', () => {
  let dir: string;
  const sessionId = '550e8400-e29b-41d4-a716-446655440000';
  const cwd = '/workspace/demo';
  const storage = () => ({ getProjectDir: () => dir });

  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), 'qwen-cwd-marker-'));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('writes the marker for a valid session id and returns a cwd-sensitive cache key', () => {
    const key = syncSessionCwdMarker({
      storage: storage(),
      sessionId,
      cwd,
      cachedKey: undefined,
      managed: false,
    });
    const filePath = sessionCwdSidecarPath(path.join(dir, 'chats'), sessionId);
    expect(typeof key).toBe('string');
    expect(readSessionCwdSidecar(filePath)).toEqual({ version: 1, cwd });
    expect(
      syncSessionCwdMarker({
        storage: storage(),
        sessionId,
        cwd: '/workspace/other',
        cachedKey: undefined,
        managed: false,
      }),
    ).not.toBe(key);
  });

  it.each(['../escape', 'nested/session', 'has space', ''])(
    'writes nothing for an invalid session id %j',
    (badId) => {
      const escapedPath = path.resolve(
        path.join(dir, 'chats'),
        `${badId}.cwd.json`,
      );
      const key = syncSessionCwdMarker({
        storage: storage(),
        sessionId: badId,
        cwd,
        cachedKey: 'prior',
        managed: false,
      });
      expect(key).toBe('prior');
      expect(existsSync(path.join(dir, 'chats'))).toBe(false);
      expect(existsSync(escapedPath)).toBe(false);
    },
  );

  it('skips rewriting when the cache key is unchanged', () => {
    const filePath = sessionCwdSidecarPath(path.join(dir, 'chats'), sessionId);
    const key = syncSessionCwdMarker({
      storage: storage(),
      sessionId,
      cwd,
      cachedKey: undefined,
      managed: false,
    });
    expect(key).toBeDefined();
    rmSync(filePath, { force: true });

    const nextKey = syncSessionCwdMarker({
      storage: storage(),
      sessionId,
      cwd,
      cachedKey: key,
      managed: false,
    });
    expect(nextKey).toBe(key);
    expect(existsSync(filePath)).toBe(false);
  });

  it('skips managed sessions and unavailable storage without throwing', () => {
    expect(
      syncSessionCwdMarker({
        storage: storage(),
        sessionId,
        cwd,
        cachedKey: undefined,
        managed: true,
      }),
    ).toBeUndefined();
    expect(
      syncSessionCwdMarker({
        storage: undefined,
        sessionId,
        cwd,
        cachedKey: undefined,
        managed: false,
      }),
    ).toBeUndefined();
    expect(
      syncSessionCwdMarker({
        storage: {},
        sessionId,
        cwd,
        cachedKey: undefined,
        managed: false,
      }),
    ).toBeUndefined();
    expect(existsSync(path.join(dir, 'chats'))).toBe(false);
  });

  it('removes a stale marker when the refresh write fails', () => {
    const filePath = sessionCwdSidecarPath(path.join(dir, 'chats'), sessionId);
    writeSessionCwdSidecar(filePath, cwd);
    const key = syncSessionCwdMarker({
      storage: storage(),
      sessionId,
      cwd: 'relative/invalid',
      cachedKey: undefined,
      managed: false,
    });
    expect(key).toBeUndefined();
    expect(readSessionCwdSidecar(filePath)).toBeUndefined();
  });

  it('persists storage projectRoot when distinct from cwd and omits it when identical', () => {
    const filePath = sessionCwdSidecarPath(path.join(dir, 'chats'), sessionId);
    const subCwd = '/workspace/demo/sessions/s1';
    const anchoredStorage = {
      getProjectDir: () => dir,
      getProjectRoot: () => cwd,
    };
    const keyWithRoot = syncSessionCwdMarker({
      storage: anchoredStorage,
      sessionId,
      cwd: subCwd,
      cachedKey: undefined,
      managed: false,
    });
    expect(keyWithRoot).toBeDefined();
    expect(readSessionCwdSidecar(filePath)).toEqual({
      version: 1,
      cwd: subCwd,
      projectRoot: cwd,
    });

    const keyEqual = syncSessionCwdMarker({
      storage: anchoredStorage,
      sessionId,
      cwd,
      cachedKey: keyWithRoot,
      managed: false,
    });
    expect(keyEqual).not.toBe(keyWithRoot);
    expect(readSessionCwdSidecar(filePath)).toEqual({
      version: 1,
      cwd,
    });
  });

  it('invalidates the cache key and rewrites the sidecar when only getProjectRoot changes', () => {
    const filePath = sessionCwdSidecarPath(path.join(dir, 'chats'), sessionId);
    const subCwd = '/workspace/demo/sessions/s1';
    const keyNoRoot = syncSessionCwdMarker({
      storage: { getProjectDir: () => dir },
      sessionId,
      cwd: subCwd,
      cachedKey: undefined,
      managed: false,
    });
    expect(readSessionCwdSidecar(filePath)).toEqual({
      version: 1,
      cwd: subCwd,
    });

    const keyRootA = syncSessionCwdMarker({
      storage: {
        getProjectDir: () => dir,
        getProjectRoot: () => '/workspace/demo',
      },
      sessionId,
      cwd: subCwd,
      cachedKey: keyNoRoot,
      managed: false,
    });
    expect(keyRootA).not.toBe(keyNoRoot);
    expect(readSessionCwdSidecar(filePath)).toEqual({
      version: 1,
      cwd: subCwd,
      projectRoot: '/workspace/demo',
    });

    const keyRootB = syncSessionCwdMarker({
      storage: {
        getProjectDir: () => dir,
        getProjectRoot: () => '/workspace/demo-other',
      },
      sessionId,
      cwd: subCwd,
      cachedKey: keyRootA,
      managed: false,
    });
    expect(keyRootB).not.toBe(keyRootA);
    expect(readSessionCwdSidecar(filePath)).toEqual({
      version: 1,
      cwd: subCwd,
      projectRoot: '/workspace/demo-other',
    });
  });
});
