/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { DaemonTranscriptBlock } from '@qwen-code/sdk/daemon';
import { describe, expect, it } from 'vitest';
import { localCommandIdOf } from './local-command';

function userBlock(
  overrides: Record<string, unknown> = {},
): DaemonTranscriptBlock {
  return {
    id: 'u1',
    kind: 'user',
    text: 'hello',
    clientReceivedAt: 0,
    createdAt: 0,
    updatedAt: 0,
    ...overrides,
  } as DaemonTranscriptBlock;
}

describe('localCommandIdOf', () => {
  it('prefers meta.localCommandId even when a real promptId exists', () => {
    expect(
      localCommandIdOf(
        userBlock({
          promptId: 'prompt-1',
          meta: { localCommandId: 'local-command:meta' },
        }),
      ),
    ).toBe('local-command:meta');
  });

  it('falls back to a local-command promptId when meta has no marker', () => {
    expect(
      localCommandIdOf(userBlock({ promptId: ' local-command:echo:1 ' })),
    ).toBe('local-command:echo:1');
  });

  it('returns undefined for ordinary turns and non-user blocks', () => {
    expect(
      localCommandIdOf(userBlock({ promptId: 'prompt-1' })),
    ).toBeUndefined();
    expect(
      localCommandIdOf({
        id: 'a1',
        kind: 'assistant',
        text: 'ok',
        clientReceivedAt: 0,
        createdAt: 0,
        updatedAt: 0,
      } as DaemonTranscriptBlock),
    ).toBeUndefined();
  });
});
