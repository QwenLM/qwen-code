/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  GH_NOT_AUTHENTICATED_MESSAGE,
  isGhAuthError,
} from '../review/lib/gh.js';
import {
  AutofixCiRefusal,
  CI_REFUSAL_CODES,
  MAX_REFUSAL_MESSAGE,
  ciNextStep,
  ciRefusalLine,
  reportCiRefusal,
  withCiRefusalHandler,
} from './refusal.js';

afterEach(() => {
  process.exitCode = undefined;
  vi.restoreAllMocks();
});

describe('autofix-ci refusal reporting', () => {
  it('bounds huge messages inside the stderr cap and strips control characters', () => {
    const line = ciRefusalLine(
      new AutofixCiRefusal(
        'failed',
        `\u0007\u200b\u202e${'a'.repeat(100_000)}`,
      ),
    );
    expect(JSON.stringify(line).length).toBeLessThanOrEqual(
      MAX_REFUSAL_MESSAGE + 128,
    );
    expect(
      [...line.message].some((ch) => {
        const code = ch.codePointAt(0)!;
        return code < 0x20 || code === 0x200b || code === 0x202e;
      }),
    ).toBe(false);
    expect(line.message.length).toBeLessThanOrEqual(MAX_REFUSAL_MESSAGE);
  });

  it('maps every refusal code to a non-empty next step', () => {
    for (const code of CI_REFUSAL_CODES) {
      expect(ciNextStep(code).length).toBeGreaterThan(0);
    }
    const triage = ciRefusalLine(
      new AutofixCiRefusal('invalid_config', 'triage', 'triage_only'),
    );
    expect(triage.next).toBe('triage_only');
  });

  it('maps gh authentication errors to a stable non-leaking message', () => {
    const err = { stderr: 'gh: Bad credentials token=ghs_secret' };
    expect(isGhAuthError(err)).toBe(true);
    const line = ciRefusalLine(err);
    expect(line.message).toBe(GH_NOT_AUTHENTICATED_MESSAGE);
    expect(line.message).not.toContain('ghs_secret');
  });

  it('reports refusals via process.exitCode instead of process.exit', () => {
    const write = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);
    const exit = vi
      .spyOn(process, 'exit')
      .mockImplementation((() => undefined) as never);

    reportCiRefusal(new AutofixCiRefusal('busy', 'locked'));

    expect(exit).not.toHaveBeenCalled();
    expect(process.exitCode).toBe(1);
    expect(String(write.mock.calls[0]?.[0])).toContain('"refused":"busy"');
  });

  it('withCiRefusalHandler converts thrown refusals into exitCode 1', async () => {
    vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const handler = withCiRefusalHandler(async () => {
      throw new AutofixCiRefusal('diff_budget_exceeded', 'too big');
    });
    await handler({} as never);
    expect(process.exitCode).toBe(1);
  });
});
