/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { BRAND_NAME } from '../../config/brand.js';
import type { ToolRegistry } from '../../tools/tool-registry.js';
import { describe, it, expect } from 'vitest';
import { GeneralPurposeAgent } from './general-purpose-agent.js';
import { makeFakeConfig } from '../../test-utils/config.js';

describe('GeneralPurposeAgent', () => {
  it('should create a valid general-purpose agent definition', () => {
    const config = makeFakeConfig();
    const agent = GeneralPurposeAgent(config);

    expect(agent.name).toBe('general-purpose');
    expect(agent.kind).toBe('local');
    expect(agent.modelConfig.model).toBe('inherit');
    expect(agent.toolConfig?.tools).toEqual(['*']);
    expect(agent.promptConfig.systemPrompt).toContain(BRAND_NAME);
    expect(agent.promptConfig.systemPrompt).toContain('Guidelines');
    expect(agent.promptConfig.systemPrompt).toContain(
      'Use Read when you know the specific file path.',
    );
    expect(agent.promptConfig.systemPrompt).toContain(
      'do not re-delegate your entire assignment',
    );
  });

  it('names Read only when Read is declared to the model', () => {
    const config = makeFakeConfig();
    const agent = GeneralPurposeAgent(config);
    const toolRegistry = {
      getAllTools: () => [{ name: 'Read' }, { name: 'Bash' }],
    } as unknown as ToolRegistry;

    expect(
      agent.getSystemPrompt!({
        config,
        toolRegistry,
        declaredToolNames: new Set(['Read', 'Bash']),
      }),
    ).toContain('Use Read when you know the specific file path.');

    const withoutRead = agent.getSystemPrompt!({
      config,
      toolRegistry,
      declaredToolNames: new Set(['Bash']),
    });
    expect(withoutRead).toContain(
      'Use an available file-reading tool when you know the specific file path.',
    );
    expect(withoutRead).not.toContain('Use Read');
  });
});
