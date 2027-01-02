/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { parseSessionSearchStreamEvent } from '../../src/daemon/stream-event-parsers.js';

const hit = {
  workspaceCwd: '/a',
  session: { sessionId: 's1', workspaceCwd: '/a' },
};

describe('parseSessionSearchStreamEvent', () => {
  it('rejects a frame without the protocol version', () => {
    expect(parseSessionSearchStreamEvent('done', {})).toBeUndefined();
    expect(parseSessionSearchStreamEvent('done', { v: 2 })).toBeUndefined();
  });

  it('rejects unknown event names so a newer daemon cannot break an older client', () => {
    expect(
      parseSessionSearchStreamEvent('future_frame', { v: 1 }),
    ).toBeUndefined();
  });

  it('parses start only when the workspace list matches the declared count', () => {
    expect(
      parseSessionSearchStreamEvent('start', {
        v: 1,
        totalWorkspaces: 1,
        workspaces: [{ workspaceCwd: '/a', displayName: 'A' }],
      }),
    ).toEqual({
      type: 'start',
      v: 1,
      totalWorkspaces: 1,
      workspaces: [{ workspaceCwd: '/a', displayName: 'A' }],
    });
    expect(
      parseSessionSearchStreamEvent('start', {
        v: 1,
        totalWorkspaces: 2,
        workspaces: [{ workspaceCwd: '/a' }],
      }),
    ).toBeUndefined();
    expect(
      parseSessionSearchStreamEvent('start', {
        v: 1,
        totalWorkspaces: 1,
        workspaces: [{ cwd: '/a' }],
      }),
    ).toBeUndefined();
  });

  it.each(['metadata_hits', 'content_hit'] as const)(
    'parses %s and requires a session id',
    (event) => {
      expect(parseSessionSearchStreamEvent(event, { v: 1, ...hit })).toEqual({
        type: event,
        v: 1,
        ...hit,
      });
      expect(
        parseSessionSearchStreamEvent(event, {
          v: 1,
          workspaceCwd: '/a',
          session: {},
        }),
      ).toBeUndefined();
      expect(
        parseSessionSearchStreamEvent(event, {
          v: 1,
          ...hit,
          snippet: 42,
        }),
      ).toBeUndefined();
    },
  );

  it('keeps known matchField values and drops unknown ones', () => {
    expect(
      parseSessionSearchStreamEvent('content_hit', {
        v: 1,
        ...hit,
        snippet: 'former title excerpt',
        matchField: 'title_history',
      }),
    ).toEqual({
      type: 'content_hit',
      v: 1,
      ...hit,
      snippet: 'former title excerpt',
      matchField: 'title_history',
    });
    const unknown = parseSessionSearchStreamEvent('content_hit', {
      v: 1,
      ...hit,
      snippet: 'content excerpt',
      matchField: 'future_match_field',
    });
    expect(unknown).toEqual({
      type: 'content_hit',
      v: 1,
      ...hit,
      snippet: 'content excerpt',
    });
  });

  it('parses progress and rejects out-of-range counters', () => {
    expect(
      parseSessionSearchStreamEvent('progress', {
        v: 1,
        stage: 'content',
        completedWorkspaces: 1,
        totalWorkspaces: 3,
        activeWorkspace: '/b',
        scannedFiles: 4,
        totalFiles: 200,
      }),
    ).toEqual({
      type: 'progress',
      v: 1,
      stage: 'content',
      completedWorkspaces: 1,
      totalWorkspaces: 3,
      activeWorkspace: '/b',
      scannedFiles: 4,
      totalFiles: 200,
    });
    expect(
      parseSessionSearchStreamEvent('progress', {
        v: 1,
        stage: 'content',
        completedWorkspaces: 4,
        totalWorkspaces: 3,
      }),
    ).toBeUndefined();
    expect(
      parseSessionSearchStreamEvent('progress', {
        v: 1,
        stage: 'other',
        completedWorkspaces: 0,
        totalWorkspaces: 0,
      }),
    ).toBeUndefined();
    expect(
      parseSessionSearchStreamEvent('progress', {
        v: 1,
        stage: 'content',
        completedWorkspaces: 0,
        totalWorkspaces: 1,
        scannedFiles: 9,
        totalFiles: 4,
      }),
    ).toBeUndefined();
  });

  it('parses workspace_done flags and error shape', () => {
    expect(
      parseSessionSearchStreamEvent('workspace_done', {
        v: 1,
        workspaceCwd: '/a',
        timedOut: true,
        truncated: true,
        error: { code: 'session_search_failed', message: 'boom' },
      }),
    ).toEqual({
      type: 'workspace_done',
      v: 1,
      workspaceCwd: '/a',
      timedOut: true,
      truncated: true,
      error: { code: 'session_search_failed', message: 'boom' },
    });
    expect(
      parseSessionSearchStreamEvent('workspace_done', {
        v: 1,
        workspaceCwd: '/a',
      }),
    ).toEqual({ type: 'workspace_done', v: 1, workspaceCwd: '/a' });
    expect(
      parseSessionSearchStreamEvent('workspace_done', {
        v: 1,
        workspaceCwd: '/a',
        error: { code: 'x' },
      }),
    ).toBeUndefined();
  });

  it('parses done and error frames', () => {
    expect(parseSessionSearchStreamEvent('done', { v: 1 })).toEqual({
      type: 'done',
      v: 1,
    });
    expect(
      parseSessionSearchStreamEvent('error', {
        v: 1,
        status: 500,
        code: 'session_search_failed',
        message: 'boom',
      }),
    ).toEqual({
      type: 'error',
      v: 1,
      status: 500,
      code: 'session_search_failed',
      message: 'boom',
    });
    expect(
      parseSessionSearchStreamEvent('error', { v: 1, status: 500 }),
    ).toBeUndefined();
  });
});
