/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { makeFakeConfig } from '@qwen-code/core';
import { describe, expect, it, vi } from 'vitest';
import type { ThreadCallContext } from '../contract/hostContext.js';
import type { ThreadSessionInternals } from '../contract/handlerContract.js';
import { applyLanguage, setLanguage } from './configurationHandlers.js';

function makeSession() {
  const config = makeFakeConfig({ language: 'English' });
  const refreshRuntimeContext = vi.fn();
  const session = {
    requireConfig: () => config,
    peekQueryRunner: () => ({ refreshRuntimeContext }),
  } as unknown as ThreadSessionInternals;
  return { config, refreshRuntimeContext, session };
}

const ctx = {} as ThreadCallContext;

describe('setLanguage', () => {
  it('writes the session Config without refreshing the query runtime', async () => {
    const { config, refreshRuntimeContext, session } = makeSession();

    await expect(setLanguage(session, ctx, ' 简体中文 ')).resolves.toEqual({
      language: '简体中文',
    });
    expect(config.getLanguage()).toBe('简体中文');
    expect(refreshRuntimeContext).not.toHaveBeenCalled();
  });

  it.each([null, undefined])('%s clears the language', async (language) => {
    const { config, session } = makeSession();

    await expect(setLanguage(session, ctx, language)).resolves.toEqual({
      language: null,
    });
    expect(config.getLanguage()).toBeUndefined();
  });

  it('rejects a non-string with invalid language and leaves Config unchanged', async () => {
    const { config, session } = makeSession();

    await expect(
      setLanguage(session, ctx, 42 as unknown as string),
    ).rejects.toMatchObject({ message: 'invalid language' });
    expect(config.getLanguage()).toBe('English');
  });

  it('applyLanguage returns the normalized language', () => {
    const { config, session } = makeSession();

    expect(applyLanguage(session, 'Deutsch')).toEqual({ language: 'Deutsch' });
    expect(config.getLanguage()).toBe('Deutsch');
  });
});
