/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import { BridgeClient } from '../../bridgeClient.js';

describe('BridgeClient — create-sub-session stack parameters', () => {
  const noFlow = () => {
    throw new Error('test: should not run');
  };

  function makeClientWithCreateSubSession(
    onCreateSubSession:
      | ((info: {
          prompt: string;
          completion: 'sent' | 'first-turn';
          model?: string;
          groupId?: string;
          name?: string;
          sourceType?: string;
          sourceId?: string;
          callerSessionId?: string;
          isolation?: 'worktree';
          baseSessionId?: string;
          baseRef?: string;
          dependsOnSessionIds?: readonly string[];
        }) => Promise<{
          sessionId: string;
          result?: string;
          stopReason?: string;
        }>)
      | undefined,
  ) {
    return new BridgeClient(
      (() => undefined) as never,
      noFlow as never,
      { request: noFlow } as never,
      0,
      Infinity,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      onCreateSubSession,
    );
  }

  const METHOD = 'qwen/control/create-sub-session';

  it('merges baseSessionId into the dependency list at the boundary', async () => {
    const create = vi.fn(async () => ({ sessionId: 'sub' }));
    const client = makeClientWithCreateSubSession(create);
    await client.extMethod(METHOD, {
      prompt: 'edit',
      completion: 'sent',
      callerSessionId: 'parent',
      isolation: 'worktree',
      baseSessionId: 'upstream',
      dependsOnSessionIds: ['upstream', 'sibling', 'sibling'],
    });
    expect(create).toHaveBeenCalledWith(
      expect.objectContaining({
        baseSessionId: 'upstream',
        dependsOnSessionIds: ['upstream', 'sibling'],
      }),
    );
  });

  it('forwards a valid baseRef to the launcher', async () => {
    const create = vi.fn(async () => ({ sessionId: 'sub' }));
    const client = makeClientWithCreateSubSession(create);

    await client.extMethod(METHOD, {
      prompt: 'edit',
      completion: 'sent',
      callerSessionId: 'parent',
      isolation: 'worktree',
      baseRef: 'feat/base',
    });

    expect(create).toHaveBeenCalledWith(
      expect.objectContaining({ isolation: 'worktree', baseRef: 'feat/base' }),
    );
  });

  it('omits baseRef when the caller names none', async () => {
    const create = vi.fn(async (_info: { baseRef?: string }) => ({
      sessionId: 'sub',
    }));
    const client = makeClientWithCreateSubSession(create);

    await client.extMethod(METHOD, {
      prompt: 'edit',
      completion: 'sent',
      callerSessionId: 'parent',
      isolation: 'worktree',
    });

    expect(create.mock.calls[0]?.[0]).not.toHaveProperty('baseRef');
  });

  it('rejects stack parameters that are not a new local worktree session', async () => {
    const create = vi.fn(async () => ({ sessionId: 'sub' }));
    const client = makeClientWithCreateSubSession(create);
    const base = {
      prompt: 'edit',
      completion: 'sent',
      callerSessionId: 'parent',
    };
    for (const extra of [
      { baseSessionId: 'upstream' },
      { baseRef: 'main' },
      { dependsOnSessionIds: ['upstream'] },
    ]) {
      await expect(
        client.extMethod(METHOD, { ...base, ...extra }),
      ).rejects.toThrow(/require isolation: "worktree"/);
    }
    await expect(
      client.extMethod(METHOD, {
        ...base,
        isolation: 'worktree',
        baseSessionId: 'upstream',
        baseRef: 'main',
      }),
    ).rejects.toThrow(/mutually exclusive/);
    expect(create).not.toHaveBeenCalled();
  });

  it.each([
    ['an unknown baseSessionId shape', { baseSessionId: 'bad\nid' }],
    ['an oversized baseSessionId', { baseSessionId: 'x'.repeat(257) }],
    ['a flag-shaped baseRef', { baseRef: '--upload-pack=touch /tmp/pwn' }],
    ['a range baseRef', { baseRef: 'a..b' }],
    ['a reflog baseRef', { baseRef: 'main@{1}' }],
    ['a whitespace baseRef', { baseRef: 'main branch' }],
    ['an empty dependency list', { dependsOnSessionIds: [] }],
    [
      'an oversized dependency list',
      {
        dependsOnSessionIds: Array.from({ length: 17 }, (_, i) => `s-${i}`),
      },
    ],
    [
      'a malformed dependency entry',
      { dependsOnSessionIds: ['ok', 'bad\nid'] },
    ],
    ['a non-array dependency list', { dependsOnSessionIds: 'upstream' }],
  ])('rejects %s', async (_label, extra) => {
    const create = vi.fn(async () => ({ sessionId: 'sub' }));
    const client = makeClientWithCreateSubSession(create);
    await expect(
      client.extMethod(METHOD, {
        prompt: 'edit',
        completion: 'sent',
        callerSessionId: 'parent',
        isolation: 'worktree',
        ...extra,
      }),
    ).rejects.toThrow();
    expect(create).not.toHaveBeenCalled();
  });

  it('rejects a dependency list that overflows once baseSessionId merges in', async () => {
    const create = vi.fn(async () => ({ sessionId: 'sub' }));
    const client = makeClientWithCreateSubSession(create);
    const args = {
      prompt: 'edit',
      completion: 'sent',
      callerSessionId: 'parent',
      isolation: 'worktree',
      dependsOnSessionIds: Array.from({ length: 16 }, (_, i) => `s-${i}`),
    };
    await expect(
      client.extMethod(METHOD, { ...args, baseSessionId: 'upstream' }),
    ).rejects.toThrow(/exceeds the 16-dependency limit/);
    // Already listed: dedupe keeps it at the boundary.
    await expect(
      client.extMethod(METHOD, { ...args, baseSessionId: 's-0' }),
    ).resolves.toEqual({ sessionId: 'sub' });
  });
});
