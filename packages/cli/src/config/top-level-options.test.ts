/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import {
  APPROVAL_MODE_INFO,
  APPROVAL_MODES,
} from '@qwen-code/qwen-code-core/config/approval-mode.js';
import { AuthType } from '@qwen-code/qwen-code-core/core/contentGenerator.js';
import { DEFAULT_COMMAND_OPTIONS } from './top-level-options.js';

// top-level-options.ts imports core's leaf approval-mode and auth-type modules
// directly so the bootstrap entry stays off the core barrel without duplicating
// enum values or descriptions. Pin the resulting option choices, descriptions,
// and display ordering here.
describe('shared option definitions stay in sync with core', () => {
  it('uses core ApprovalMode values in the --approval-mode choices', () => {
    expect(DEFAULT_COMMAND_OPTIONS['approval-mode'].choices).toEqual(
      APPROVAL_MODES,
    );
  });

  it('uses core approval-mode descriptions in the --approval-mode help', () => {
    const expected = APPROVAL_MODES.map(
      (mode) => `${mode} (${APPROVAL_MODE_INFO[mode].description})`,
    ).join(', ');

    expect(DEFAULT_COMMAND_OPTIONS['approval-mode'].description).toContain(
      expected,
    );
  });

  it('explains how implicit auto and explicit default differ for qwen -p', () => {
    const { description } = DEFAULT_COMMAND_OPTIONS['approval-mode'];
    expect(description).toContain(
      'In trusted folders, qwen and qwen -p default to auto unless configured otherwise',
    );
    expect(description).toContain(
      'read local files outside the workspace without asking',
    );
    expect(description).toContain(
      '--approval-mode default, qwen -p declines reads that need confirmation',
    );
  });

  it('includes every core AuthType in the --auth-type choices in display order', () => {
    const choices: readonly string[] =
      DEFAULT_COMMAND_OPTIONS['auth-type'].choices;

    expect([...choices].sort()).toEqual([...Object.values(AuthType)].sort());
    expect(choices).toEqual([
      AuthType.USE_OPENAI,
      AuthType.USE_OPENAI_RESPONSES,
      AuthType.USE_ANTHROPIC,
      AuthType.QWEN_OAUTH,
      AuthType.QWEN_SUBSCRIPTION,
      AuthType.USE_GEMINI,
      AuthType.USE_VERTEX_AI,
    ]);
  });
});
