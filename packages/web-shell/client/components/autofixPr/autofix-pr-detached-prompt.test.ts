/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';

const { resume, submitPrompt, detach } = vi.hoisted(() => {
  const submitPrompt = vi.fn().mockResolvedValue({ promptId: 'p1' });
  const detach = vi.fn().mockResolvedValue(undefined);
  const resume = vi.fn().mockResolvedValue({
    sessionId: 's-1',
    submitPrompt,
    detach,
  });
  return { resume, submitPrompt, detach };
});

vi.mock('@qwen-code/sdk/daemon', () => ({
  DaemonSessionClient: { resume },
}));

import { startDetachedAutofixPrompt } from './autofix-pr-detached-prompt';

describe('startDetachedAutofixPrompt', () => {
  it('resumes the target session detached, submits a text prompt, and detaches', async () => {
    const client = { tag: 'daemon-client' } as never;
    await startDetachedAutofixPrompt(client, {
      sessionId: 's-1',
      workspaceCwd: '/repo',
      prompt:
        '/autofix-pr https://github.com/acme/widgets/pull/1 --in-place --watch',
      keepView: true,
      surfaceFailure: true,
    });
    expect(resume).toHaveBeenCalledWith(client, 's-1', {
      workspaceCwd: '/repo',
    });
    expect(submitPrompt).toHaveBeenCalledWith({
      prompt: [
        {
          type: 'text',
          text: '/autofix-pr https://github.com/acme/widgets/pull/1 --in-place --watch',
        },
      ],
    });
    expect(detach).toHaveBeenCalledOnce();
  });

  it('still detaches when prompt submission fails', async () => {
    resume.mockClear();
    submitPrompt.mockClear();
    detach.mockClear();
    submitPrompt.mockRejectedValueOnce(new Error('prompt failed'));
    await expect(
      startDetachedAutofixPrompt({} as never, {
        sessionId: 's-2',
        prompt: '/autofix-pr 2',
      }),
    ).rejects.toThrow('prompt failed');
    expect(resume).toHaveBeenCalledWith({}, 's-2', {});
    expect(detach).toHaveBeenCalledOnce();
  });
});
