/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { createAgentCollaborationEnabledFor } from './agent-collaboration-enabled.js';

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe('createAgentCollaborationEnabledFor', () => {
  it('captures the environment override once without reading settings', () => {
    vi.stubEnv('QWEN_CODE_ENABLE_AGENT_COLLABORATION', '1');
    const read = vi.fn(() => false);
    const reader = Object.assign(read, { forPass: vi.fn() });
    const enabledFor = createAgentCollaborationEnabledFor(reader);
    expect(enabledFor('/workspace-a')).toBe(true);
    expect(reader).not.toHaveBeenCalled();
    vi.stubEnv('QWEN_CODE_ENABLE_AGENT_COLLABORATION', '0');
    expect(enabledFor.forPass()('/workspace-b')).toBe(true);
    expect(read).not.toHaveBeenCalled();
    expect(reader.forPass).not.toHaveBeenCalled();
  });

  it('preserves the live workspace reader and its pass-scoped delegate', () => {
    vi.stubEnv('QWEN_CODE_ENABLE_AGENT_COLLABORATION', '0');
    const workspaceCwd = '/workspace-b';
    const read = vi.fn((cwd: string) => cwd === workspaceCwd);
    const reader = Object.assign(read, { forPass: vi.fn(() => read) });
    const enabledFor = createAgentCollaborationEnabledFor(reader);
    expect(enabledFor(workspaceCwd)).toBe(true);
    expect(enabledFor('/other-workspace')).toBe(false);
    const passReader = enabledFor.forPass();
    expect(passReader).toBe(read);
    expect(passReader(workspaceCwd)).toBe(true);
    expect(read).toHaveBeenNthCalledWith(1, workspaceCwd);
    expect(read).toHaveBeenNthCalledWith(2, '/other-workspace');
    expect(read).toHaveBeenNthCalledWith(3, workspaceCwd);
    expect(reader.forPass).toHaveBeenCalledTimes(1);
  });
});
