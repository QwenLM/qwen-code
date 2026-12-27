/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Config } from '../config/config.js';
import {
  applySessionStartOutputs,
  getCustomSessionTitle,
  INITIAL_USER_MESSAGE_MAX_LENGTH,
} from './session-start-outputs.js';
import { SessionStartSource, type HookOutput } from './types.js';

const output = (fields: Record<string, unknown>): HookOutput => ({
  hookSpecificOutput: { hookEventName: 'SessionStart', ...fields },
});

describe('applySessionStartOutputs', () => {
  const recordCustomTitle = vi.fn();
  const refreshCache = vi.fn();
  const config = {
    getChatRecordingService: () => ({ recordCustomTitle }),
    getSkillManager: () => ({ refreshCache }),
  } as unknown as Config;

  beforeEach(() => {
    vi.resetAllMocks();
  });

  it.each([
    SessionStartSource.Startup,
    SessionStartSource.Resume,
    SessionStartSource.Branch,
  ])('records the last hook title as a custom title on %s', async (source) => {
    await applySessionStartOutputs(
      config,
      [
        output({ sessionTitle: 'First' }),
        output({ sessionTitle: '  \x1b[31mSecond\x1b[0m\n title ' }),
        output({ sessionTitle: ' ' }),
        output({ additionalContext: 'context only' }),
      ],
      source,
    );

    expect(recordCustomTitle).toHaveBeenCalledExactlyOnceWith(
      'Second title',
      'manual',
    );
  });

  it.each([SessionStartSource.Clear, SessionStartSource.Compact])(
    'ignores the title on %s',
    async (source) => {
      await applySessionStartOutputs(
        config,
        [output({ sessionTitle: 'Renamed' })],
        source,
      );

      expect(recordCustomTitle).not.toHaveBeenCalled();
    },
  );

  it('ignores a title longer than a rename accepts', async () => {
    await applySessionStartOutputs(
      config,
      [output({ sessionTitle: 'x'.repeat(201) })],
      SessionStartSource.Startup,
    );

    expect(recordCustomTitle).not.toHaveBeenCalled();
  });

  it('reloads skills once when any hook asks for it', async () => {
    await applySessionStartOutputs(
      config,
      [
        output({ reloadSkills: true }),
        output({ reloadSkills: 'yes' }),
        output({ reloadSkills: true }),
      ],
      SessionStartSource.Compact,
    );

    expect(refreshCache).toHaveBeenCalledOnce();
  });

  it('does not reload skills unless asked', async () => {
    await applySessionStartOutputs(
      config,
      [output({ reloadSkills: false }), {}],
      SessionStartSource.Startup,
    );

    expect(refreshCache).not.toHaveBeenCalled();
  });

  it('keeps going when the skill reload fails', async () => {
    refreshCache.mockRejectedValueOnce(new Error('disk gone'));

    await expect(
      applySessionStartOutputs(
        config,
        [output({ sessionTitle: 'Named', reloadSkills: true })],
        SessionStartSource.Startup,
      ),
    ).resolves.toBeUndefined();
    expect(recordCustomTitle).toHaveBeenCalledWith('Named', 'manual');
  });

  it.each([SessionStartSource.Startup, SessionStartSource.Resume])(
    'returns the last hook first message on %s',
    async (source) => {
      await expect(
        applySessionStartOutputs(
          config,
          [
            output({ initialUserMessage: 'First' }),
            output({ initialUserMessage: '  Second\n' }),
            output({ initialUserMessage: ' \n' }),
            output({ additionalContext: 'context only' }),
          ],
          source,
        ),
      ).resolves.toBe('  Second\n');
    },
  );

  it.each([
    SessionStartSource.Branch,
    SessionStartSource.Clear,
    SessionStartSource.Compact,
  ])('ignores a first message on %s', async (source) => {
    await expect(
      applySessionStartOutputs(
        config,
        [output({ initialUserMessage: 'Again' })],
        source,
      ),
    ).resolves.toBeUndefined();
  });

  it('cuts a first message to its limit', async () => {
    const limit = 'a'.repeat(INITIAL_USER_MESSAGE_MAX_LENGTH);

    await expect(
      applySessionStartOutputs(
        config,
        [output({ initialUserMessage: limit })],
        SessionStartSource.Startup,
      ),
    ).resolves.toBe(limit);
    await expect(
      applySessionStartOutputs(
        config,
        [output({ initialUserMessage: `${limit}b` })],
        SessionStartSource.Startup,
      ),
    ).resolves.toBe(limit);
  });
});

describe('getCustomSessionTitle', () => {
  const withTitle = (
    title: string | undefined,
    source: 'manual' | 'auto' | undefined,
  ) =>
    ({
      getChatRecordingService: () => ({
        getCurrentCustomTitle: () => title,
        getCurrentTitleSource: () => source,
      }),
    }) as unknown as Config;

  it.each([
    ['a manual title', withTitle('Named', 'manual'), 'Named'],
    [
      'a title older than title sources',
      withTitle('Named', undefined),
      'Named',
    ],
    ['a generated title', withTitle('Generated', 'auto'), undefined],
    ['no title', withTitle(undefined, undefined), undefined],
    [
      'no recording',
      { getChatRecordingService: () => undefined } as unknown as Config,
      undefined,
    ],
  ])('reads %s', (_case, config, expected) => {
    expect(getCustomSessionTitle(config)).toBe(expected);
  });
});
