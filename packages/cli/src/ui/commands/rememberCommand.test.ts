/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import { rememberCommand } from './rememberCommand.js';
import { createMockCommandContext } from '../../test-utils/mockCommandContext.js';
import { MessageType } from '../types.js';

const EXPECTED_ADVISORY_NOTICE =
  'Memories are advisory context, not enforced rules. Use /permissions or hooks for rules that must be enforced.';

describe('rememberCommand', () => {
  it('returns error when no argument is given', () => {
    const context = createMockCommandContext();
    const result = rememberCommand.action?.(context, '');
    expect(result).toEqual({
      type: 'message',
      messageType: 'error',
      content: expect.stringContaining('/remember'),
    });
    expect(context.ui.addItem).not.toHaveBeenCalled();
  });

  it('returns error when config is not loaded', () => {
    const context = createMockCommandContext({ services: { config: null } });
    const result = rememberCommand.action?.(context, 'something');
    expect(result).toEqual({
      type: 'message',
      messageType: 'error',
      content: expect.stringContaining('Config'),
    });
    expect(context.ui.addItem).not.toHaveBeenCalled();
  });

  it('routes to managed memory when available', () => {
    const context = createMockCommandContext({
      services: {
        config: {
          isManagedMemoryAvailable: vi.fn().mockReturnValue(true),
          getProjectRoot: vi.fn().mockReturnValue('/tmp/test-project'),
        },
      },
    });
    const result = rememberCommand.action?.(context, 'user prefers dark mode');
    expect(result).toMatchObject({
      type: 'submit_prompt',
      content: expect.stringContaining('user prefers dark mode'),
    });
    expect((result as { content: string }).content).toContain('memory system');
    expect((result as { content: string }).content).not.toContain(
      '<user-content>',
    );
    expect(result).not.toHaveProperty('refreshContextFilesOnWrite');
    expect(context.ui.addItem).toHaveBeenCalledWith(
      {
        type: MessageType.INFO,
        text: EXPECTED_ADVISORY_NOTICE,
      },
      expect.any(Number),
    );
  });

  it('falls back to QWEN.md in bare mode', () => {
    const context = createMockCommandContext({
      services: {
        config: {
          isManagedMemoryAvailable: vi.fn().mockReturnValue(false),
          getProjectRoot: vi.fn().mockReturnValue('/tmp/test-project'),
        },
      },
    });
    const result = rememberCommand.action?.(context, 'some fact');
    expect(result).toMatchObject({
      type: 'submit_prompt',
      content: expect.stringContaining('some fact'),
    });
    expect((result as { content: string }).content).toContain('QWEN.md');
    expect(result).toHaveProperty('refreshContextFilesOnWrite', true);
    expect(context.ui.addItem).toHaveBeenCalledWith(
      {
        type: MessageType.INFO,
        text: EXPECTED_ADVISORY_NOTICE,
      },
      expect.any(Number),
    );
  });

  it('handles contexts without ui safely', () => {
    const context = createMockCommandContext({
      services: {
        config: {
          isManagedMemoryAvailable: vi.fn().mockReturnValue(true),
          getProjectRoot: vi.fn().mockReturnValue('/tmp/test-project'),
        },
      },
    });
    const minimalContext = {
      ...context,
      ui: undefined,
    } as unknown as Parameters<NonNullable<typeof rememberCommand.action>>[0];
    const result = rememberCommand.action?.(minimalContext, 'minimal fact');
    expect(result).toMatchObject({
      type: 'submit_prompt',
      content: expect.stringContaining('minimal fact'),
    });
  });

  it('declares acp in supportedModes', () => {
    expect(rememberCommand.supportedModes).toEqual(['interactive', 'acp']);
  });
});
