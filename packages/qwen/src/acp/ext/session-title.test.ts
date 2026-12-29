/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import {
  handleSessionTitle,
  SESSION_TITLE_MAX_LENGTH,
  type SessionTitleHost,
} from './session-title.js';

const ID = '11111111-1111-4111-8111-11111111111a';

function setup(initialTitle?: string) {
  let title = initialTitle;
  const setTitle = vi.fn(async (_id: string, next: string) => {
    title = next;
  });
  const persistTitle = vi.fn(async () => true);
  const markTitleSource = vi.fn();
  const host: SessionTitleHost = {
    isLive: (id) => id === ID,
    getCurrentTitle: () => title,
    setTitle,
    persistTitle,
    markTitleSource,
  };
  return { host, setTitle, persistTitle, markTitleSource };
}

describe('handleSessionTitle', () => {
  it('sets and persists a manual displayName', async () => {
    const { host, setTitle, persistTitle, markTitleSource } = setup();
    expect(
      await handleSessionTitle(
        { sessionId: ID.toUpperCase(), displayName: 'Fix login bug' },
        host,
      ),
    ).toEqual({
      sessionId: ID,
      displayName: 'Fix login bug',
      titleSource: 'manual',
      persisted: true,
    });
    expect(markTitleSource).toHaveBeenCalledWith(ID, 'manual');
    expect(setTitle).toHaveBeenCalledWith(ID, 'Fix login bug');
    expect(persistTitle).toHaveBeenCalledWith(ID, 'Fix login bug');
  });

  it('persists an initialDisplayName only when untitled', async () => {
    const { host, setTitle } = setup();
    expect(
      await handleSessionTitle(
        { sessionId: ID, initialDisplayName: 'First prompt' },
        host,
      ),
    ).toEqual({
      sessionId: ID,
      displayName: 'First prompt',
      titleSource: 'auto',
      persisted: true,
    });
    expect(setTitle).toHaveBeenCalledTimes(1);

    // Second initialDisplayName must not clobber existing title.
    expect(
      await handleSessionTitle(
        { sessionId: ID, initialDisplayName: 'Late auto title' },
        host,
      ),
    ).toEqual({
      sessionId: ID,
      displayName: 'Late auto title',
      titleSource: 'auto',
      persisted: false,
    });
    expect(setTitle).toHaveBeenCalledTimes(1);
  });

  it('reports persisted: false when disk persistence fails', async () => {
    const { host, persistTitle } = setup();
    persistTitle.mockResolvedValueOnce(false);
    expect(
      await handleSessionTitle(
        { sessionId: ID, displayName: 'New name', titleSource: 'auto' },
        host,
      ),
    ).toEqual({
      sessionId: ID,
      displayName: 'New name',
      titleSource: 'auto',
      persisted: false,
    });
  });

  it.each([
    [{}],
    [{ sessionId: '', displayName: 'ok' }],
    [{ sessionId: ID }],
    [{ sessionId: ID, displayName: '   ' }],
    [{ sessionId: ID, displayName: 'a'.repeat(SESSION_TITLE_MAX_LENGTH + 1) }],
    [{ sessionId: ID, displayName: 'ok', titleSource: 'other' }],
    [{ sessionId: '22222222-2222-4222-8222-222222222222', displayName: 'ok' }],
  ])('rejects invalid params %j', async (params) => {
    const { host } = setup();
    await expect(handleSessionTitle(params, host)).rejects.toMatchObject({
      code: -32602,
    });
  });
});
