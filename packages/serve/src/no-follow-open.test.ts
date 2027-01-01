/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

const { openNoFollowMock } = vi.hoisted(() => ({
  openNoFollowMock: vi.fn(),
}));

vi.mock('@qwen-code/qwen-code-core/noFollowOpen', async (importOriginal) => {
  const actual =
    await importOriginal<
      typeof import('@qwen-code/qwen-code-core/noFollowOpen')
    >();
  return { ...actual, openNoFollow: openNoFollowMock };
});

import { UNVERIFIABLE_IDENTITY_CODE } from '@qwen-code/qwen-code-core/noFollowOpen';
import { openNoFollowRegularFileForRead } from './no-follow-open.js';

function errnoError(code: string): NodeJS.ErrnoException {
  return Object.assign(new Error(code), { code });
}

describe('openNoFollowRegularFileForRead', () => {
  beforeEach(() => {
    openNoFollowMock.mockReset();
  });

  it('maps unverifiable inode identity distinctly from symlink and other errno kinds', async () => {
    const cases: Array<{ code: string; kind: string }> = [
      { code: UNVERIFIABLE_IDENTITY_CODE, kind: 'unverifiable' },
      { code: 'ELOOP', kind: 'symlink' },
      { code: 'ENOENT', kind: 'missing' },
      { code: 'EISDIR', kind: 'non-regular' },
    ];
    for (const { code, kind } of cases) {
      openNoFollowMock.mockRejectedValueOnce(errnoError(code));
      await expect(
        openNoFollowRegularFileForRead('/tmp/no-follow-test'),
      ).resolves.toEqual({ ok: false, kind });
    }
  });

  it('closes non-regular handles and rethrows unexpected errno errors', async () => {
    const close = vi.fn().mockResolvedValue(undefined);
    openNoFollowMock.mockResolvedValueOnce({
      stat: vi.fn().mockResolvedValue({ isFile: () => false }),
      close,
    });
    await expect(
      openNoFollowRegularFileForRead('/tmp/no-follow-test'),
    ).resolves.toEqual({ ok: false, kind: 'non-regular' });
    expect(close).toHaveBeenCalledTimes(1);

    openNoFollowMock.mockRejectedValueOnce(errnoError('EACCES'));
    await expect(
      openNoFollowRegularFileForRead('/tmp/no-follow-test'),
    ).rejects.toMatchObject({ code: 'EACCES' });
  });
});
