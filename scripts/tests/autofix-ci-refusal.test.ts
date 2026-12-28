/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  GH_NOT_AUTHENTICATED_MESSAGE,
  isGhAuthError,
} from '../../packages/serve/src/support/commands/review/lib/gh-auth-error.js';
import {
  AutofixCiRefusal,
  CI_REFUSAL_CODES,
  MAX_REFUSAL_MESSAGE,
  ciNextStep,
  ciRefusalLine,
  reportCiRefusal,
  withCiRefusalHandler,
} from '../../packages/serve/src/support/commands/autofix-ci/refusal.js';
afterEach(() => {
  process.exitCode = undefined;
  vi.restoreAllMocks();
});
describe('autofix-ci refusal reporting', () => {
  it('bounds messages, strips controls, maps refusal codes, masks gh auth errors, and reports via exitCode', async () => {
    const message = `\u0007\u200b\u202e${'a'.repeat(100_000)}`;
    const capped = ciRefusalLine(new AutofixCiRefusal('failed', message));
    const cap = MAX_REFUSAL_MESSAGE + 128;
    expect(JSON.stringify(capped).length).toBeLessThanOrEqual(cap);
    const unsafeCode = (c: number) => c < 0x20 || c === 0x200b || c === 0x202e;
    expect(
      [...capped.message].some((ch) => unsafeCode(ch.codePointAt(0)!)),
    ).toBe(false);
    for (const code of CI_REFUSAL_CODES) {
      expect(ciNextStep(code).length).toBeGreaterThan(0);
    }
    expect([
      ciNextStep('worktree_dirty'),
      ciNextStep('worktree_untrusted'),
      ciRefusalLine(
        new AutofixCiRefusal('invalid_config', 'triage', 'triage_only'),
      ).next,
    ]).toEqual(['report', 'cleanup', 'triage_only']);
    const err = { stderr: 'gh: Bad credentials token=ghs_secret' };
    expect(isGhAuthError(err)).toBe(true);
    const line = ciRefusalLine(err);
    expect(line.message).toBe(GH_NOT_AUTHENTICATED_MESSAGE);
    expect(line.message).not.toContain('ghs_secret');
    const write = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);
    const exit = vi
      .spyOn(process, 'exit')
      .mockImplementation((() => undefined) as never);
    reportCiRefusal(new AutofixCiRefusal('busy', 'locked'));
    expect([exit.mock.calls.length, process.exitCode]).toEqual([0, 1]);
    expect(String(write.mock.calls[0]?.[0])).toContain('"refused":"busy"');
    process.exitCode = undefined;
    await withCiRefusalHandler(async () => {
      throw new AutofixCiRefusal('diff_budget_exceeded', 'too big');
    })({} as never);
    expect(process.exitCode).toBe(1);
  });
});
