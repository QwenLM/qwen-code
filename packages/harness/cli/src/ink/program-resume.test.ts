/**
 * @license
 * SPDX-License-Identifier: MIT
 *
 * Part of the vendored fork of @jrichman/ink v6.6.7, ported to TypeScript
 * with modifications by the Qwen Team. Original work Copyright (c) Vadym
 * Demedes <vadimdemedes@hey.com> (github.com/vadimdemedes), licensed MIT.
 * See packages/cli/src/ink/LICENSE for the full MIT text.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  buildProgramResumeSequence,
  captureProgramResumeToken,
  clearProgramResumeOnUserQuit,
  ENV_PROGRAM_RESUME,
  isProgramResumeEnabled,
  markProgramResumeReported,
  resetProgramResumeForTesting,
} from './program-resume.js';
import { OSC7577_TOKEN_ENV } from './termio/programResume.js';

describe('program-resume state', () => {
  beforeEach(() => {
    resetProgramResumeForTesting();
  });

  it('captures OSC7577_TOKEN into memory and immediately scrubs it from env', () => {
    const env: NodeJS.ProcessEnv = {
      [OSC7577_TOKEN_ENV]: 'secret-pty-token',
      OTHER_VAR: 'keep',
    };

    expect(captureProgramResumeToken(env)).toBe(true);
    expect(OSC7577_TOKEN_ENV in env).toBe(false);
    expect(env['OTHER_VAR']).toBe('keep');
    expect(isProgramResumeEnabled(env, true)).toBe(true);

    const seq = buildProgramResumeSequence({
      argv: ['qodercli'],
      pid: 123,
      time: 1000,
    });
    expect(seq).toMatch(
      /^\x1b\]7577;pid=123:time=1000:argv=[^:]+:mac=[0-9a-f]{64}\x1b\\$/,
    );
  });

  it('scrubs empty or whitespace tokens without enabling reporting', () => {
    const env: NodeJS.ProcessEnv = { [OSC7577_TOKEN_ENV]: '   ' };
    expect(captureProgramResumeToken(env)).toBe(false);
    expect(OSC7577_TOKEN_ENV in env).toBe(false);
    expect(isProgramResumeEnabled(env, true)).toBe(false);
    expect(buildProgramResumeSequence({ argv: ['qodercli'] })).toBeUndefined();
  });

  it('disables reporting when non-TTY, explicitly disabled via env, or old VTE', () => {
    const env: NodeJS.ProcessEnv = { [OSC7577_TOKEN_ENV]: 'tok' };
    captureProgramResumeToken(env);

    expect(isProgramResumeEnabled({}, false)).toBe(false);
    expect(isProgramResumeEnabled({ [ENV_PROGRAM_RESUME]: '0' }, true)).toBe(
      false,
    );
    expect(isProgramResumeEnabled({ VTE_VERSION: '5200' }, true)).toBe(false);
    expect(isProgramResumeEnabled({ VTE_VERSION: '5300' }, true)).toBe(true);
  });

  it('is a no-op when nothing was reported yet, and disarms late reports after user_quit', () => {
    captureProgramResumeToken({ [OSC7577_TOKEN_ENV]: 'tok' });
    const write = vi.fn();

    expect(clearProgramResumeOnUserQuit(write)).toBe(false);
    expect(write).not.toHaveBeenCalled();
    expect(isProgramResumeEnabled({}, true)).toBe(false);
    expect(buildProgramResumeSequence({ argv: ['qodercli'] })).toBeUndefined();
  });

  it('emits clear=1 once on user quit and blocks subsequent late registrations during shutdown', () => {
    captureProgramResumeToken({ [OSC7577_TOKEN_ENV]: 'tok' });
    const write = vi.fn();

    markProgramResumeReported(true);
    expect(clearProgramResumeOnUserQuit(write)).toBe(true);
    expect(write).toHaveBeenCalledTimes(1);
    expect(write.mock.calls[0]?.[0]).toMatch(
      /^\x1b\]7577;pid=\d+:time=\d+:clear=1:mac=[0-9a-f]{64}\x1b\\$/,
    );

    // Second call is a no-op and further reports are disarmed during shutdown.
    expect(clearProgramResumeOnUserQuit(write)).toBe(false);
    expect(write).toHaveBeenCalledTimes(1);
    expect(isProgramResumeEnabled({}, true)).toBe(false);
    expect(buildProgramResumeSequence({ argv: ['qodercli'] })).toBeUndefined();
  });

  it('does not emit clear=1 when no token was captured', () => {
    markProgramResumeReported(true);
    const write = vi.fn();
    expect(clearProgramResumeOnUserQuit(write)).toBe(false);
    expect(write).not.toHaveBeenCalled();
  });
});
