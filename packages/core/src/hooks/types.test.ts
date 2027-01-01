/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import {
  MAX_USER_PROMPT_EXPANSION_ADDITIONAL_CONTEXT_LENGTH,
  createHookOutput,
  isBlockingHookOutput,
  DefaultHookOutput,
  PreToolUseHookOutput,
  UserPromptExpansionHookOutput,
  HookEventName,
  isToolArtifactLike,
  toUpdatedToolOutput,
} from './types.js';

describe('UserPromptSubmit getAdditionalContext', () => {
  it('sanitizes additionalContext', () => {
    const output = createHookOutput('UserPromptSubmit', {
      hookSpecificOutput: { additionalContext: '<xml>value</xml>' },
    });

    expect(output.getAdditionalContext()).toBe('&lt;xml&gt;value&lt;/xml&gt;');
  });
});

describe('UserPromptExpansionHookOutput.getAdditionalContext', () => {
  it('returns undefined when hookSpecificOutput is absent', () => {
    expect(
      new UserPromptExpansionHookOutput().getAdditionalContext(),
    ).toBeUndefined();
  });

  it('returns undefined when additionalContext is absent', () => {
    expect(
      new UserPromptExpansionHookOutput({
        hookSpecificOutput: {},
      }).getAdditionalContext(),
    ).toBeUndefined();
  });

  it('returns undefined when additionalContext is not a string', () => {
    expect(
      new UserPromptExpansionHookOutput({
        hookSpecificOutput: { additionalContext: 123 },
      }).getAdditionalContext(),
    ).toBeUndefined();
  });

  it('preserves empty-string semantics', () => {
    expect(
      new UserPromptExpansionHookOutput({
        hookSpecificOutput: { additionalContext: '' },
      }).getAdditionalContext(),
    ).toBe('');
  });

  it('escapes ampersands and angle brackets before capping the result', () => {
    const output = new UserPromptExpansionHookOutput({
      hookSpecificOutput: {
        additionalContext: `a&b<${'x'.repeat(
          MAX_USER_PROMPT_EXPANSION_ADDITIONAL_CONTEXT_LENGTH,
        )}`,
      },
    });

    const result = output.getAdditionalContext();

    expect(result).toHaveLength(
      MAX_USER_PROMPT_EXPANSION_ADDITIONAL_CONTEXT_LENGTH,
    );
    expect(result?.startsWith('a&amp;b&lt;')).toBe(true);
    expect(result).not.toContain('<');
  });

  it('does not leave a partial entity after truncation', () => {
    const output = new UserPromptExpansionHookOutput({
      hookSpecificOutput: {
        additionalContext:
          'x'.repeat(MAX_USER_PROMPT_EXPANSION_ADDITIONAL_CONTEXT_LENGTH - 1) +
          '<',
      },
    });

    const result = output.getAdditionalContext();

    expect(result).toBe(
      'x'.repeat(MAX_USER_PROMPT_EXPANSION_ADDITIONAL_CONTEXT_LENGTH - 1),
    );
  });

  it('does not leave a partial ampersand entity after truncation', () => {
    const output = new UserPromptExpansionHookOutput({
      hookSpecificOutput: {
        additionalContext:
          'x'.repeat(MAX_USER_PROMPT_EXPANSION_ADDITIONAL_CONTEXT_LENGTH - 2) +
          '&',
      },
    });

    const result = output.getAdditionalContext();

    expect(result).toBe(
      'x'.repeat(MAX_USER_PROMPT_EXPANSION_ADDITIONAL_CONTEXT_LENGTH - 2),
    );
  });
});

describe('terminalSequence on HookOutput', () => {
  it('DefaultHookOutput preserves terminalSequence', () => {
    const output = new DefaultHookOutput({
      terminalSequence: '\x07',
    });
    expect(output.terminalSequence).toBe('\x07');
  });

  it('terminalSequence does not affect blocking decision', () => {
    const output = new DefaultHookOutput({
      terminalSequence: '\x1b]9;hello\x07',
      decision: 'allow',
    });
    expect(output.isBlockingDecision()).toBe(false);
    expect(output.shouldStopExecution()).toBe(false);
  });

  it('createHookOutput preserves terminalSequence for all event types', () => {
    const events = [
      HookEventName.PreToolUse,
      HookEventName.PostToolUse,
      HookEventName.Notification,
      HookEventName.Stop,
      HookEventName.PermissionRequest,
    ];
    for (const eventName of events) {
      const output = createHookOutput(eventName, {
        terminalSequence: '\x07',
      });
      expect(output.terminalSequence).toBe('\x07');
    }
  });

  it('terminalSequence defaults to undefined', () => {
    const output = new DefaultHookOutput({});
    expect(output.terminalSequence).toBeUndefined();
  });
});

describe('isToolArtifactLike', () => {
  it('accepts primitive metadata values', () => {
    expect(
      isToolArtifactLike({
        title: 'Report',
        metadata: { label: 'daily', score: 1, pinned: true, optional: null },
      }),
    ).toBe(true);
  });

  it('rejects nested and non-finite metadata values', () => {
    expect(
      isToolArtifactLike({
        title: 'Report',
        metadata: { hints: { display: 'card' } },
      }),
    ).toBe(false);
    expect(
      isToolArtifactLike({
        title: 'Report',
        metadata: { score: Number.NaN },
      }),
    ).toBe(false);
  });

  it('rejects artifact sizes the daemon store would drop', () => {
    for (const sizeBytes of [-1, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
      expect(
        isToolArtifactLike({
          title: 'Report',
          sizeBytes,
        }),
      ).toBe(false);
    }
  });
});

describe('isBlockingHookOutput', () => {
  it('blocks on a PreToolUse deny permission decision', () => {
    expect(
      isBlockingHookOutput('PreToolUse', {
        hookSpecificOutput: {
          hookEventName: 'PreToolUse',
          permissionDecision: 'deny',
        },
      }),
    ).toBe(true);
  });

  it('lets a PreToolUse allow permission decision win over decision: deny', () => {
    expect(
      isBlockingHookOutput('PreToolUse', {
        decision: 'deny',
        hookSpecificOutput: {
          hookEventName: 'PreToolUse',
          permissionDecision: 'allow',
        },
      }),
    ).toBe(false);
  });

  it.each([
    ['deny', true],
    ['allow', false],
  ] as const)(
    'classifies a PermissionRequest %s decision',
    (behavior, blocked) => {
      expect(
        isBlockingHookOutput('PermissionRequest', {
          hookSpecificOutput: { decision: { behavior } },
        }),
      ).toBe(blocked);
    },
  );

  it('lets a PermissionRequest allow decision win over decision: deny', () => {
    expect(
      isBlockingHookOutput('PermissionRequest', {
        decision: 'deny',
        hookSpecificOutput: {
          decision: { behavior: 'allow' },
        },
      }),
    ).toBe(false);
  });

  it.each([
    ['missing behavior', { hookSpecificOutput: { decision: {} } }],
    [
      'non-allow behavior',
      { hookSpecificOutput: { decision: { behavior: 'ask' } } },
    ],
    [
      'top-level deny with empty decision',
      { decision: 'deny', hookSpecificOutput: { decision: {} } },
    ],
  ] as const)(
    'treats a PermissionRequest decision with %s as blocking',
    (_, data) => {
      expect(isBlockingHookOutput('PermissionRequest', data)).toBe(true);
    },
  );

  it.each(['invalid', null])(
    'ignores malformed PermissionRequest hookSpecificOutput (%s)',
    (value) => {
      expect(
        isBlockingHookOutput('PermissionRequest', {
          hookSpecificOutput: value as unknown as Record<string, unknown>,
        }),
      ).toBe(false);
    },
  );

  it.each(['invalid', null])(
    'ignores malformed PreToolUse hookSpecificOutput (%s)',
    (value) => {
      const hookSpecificOutput = value as unknown as Record<string, unknown>;
      expect(isBlockingHookOutput('PreToolUse', { hookSpecificOutput })).toBe(
        false,
      );
      expect(
        isBlockingHookOutput('PreToolUse', {
          decision: 'deny',
          hookSpecificOutput,
        }),
      ).toBe(true);
      expect(
        new PreToolUseHookOutput({
          hookSpecificOutput,
          reason: 'fallback',
        }).getPermissionDecisionReason(),
      ).toBe('fallback');
    },
  );

  it('blocks on decision: block for other events', () => {
    expect(isBlockingHookOutput('Stop', { decision: 'block' })).toBe(true);
  });

  it('does not block on an approving decision for other events', () => {
    expect(isBlockingHookOutput('Stop', { decision: 'approve' })).toBe(false);
  });
});

describe('toUpdatedToolOutput', () => {
  it('is undefined when the hook returned no replacement', () => {
    expect(toUpdatedToolOutput(undefined)).toBeUndefined();
  });

  it.each([
    ['a string', 'redacted', 'redacted'],
    ['an empty string', '', ''],
    ['an empty list', [], []],
    [
      'text, string and inline data parts',
      [
        { text: 'a' },
        'b',
        { inlineData: { mimeType: 'image/png', data: 'AA' } },
      ],
      [
        { text: 'a' },
        { text: 'b' },
        { inlineData: { mimeType: 'image/png', data: 'AA' } },
      ],
    ],
    ['a single part', { text: 'a' }, [{ text: 'a' }]],
    [
      'a part with other fields',
      [{ text: 'a', thought: true }],
      [{ text: 'a' }],
    ],
  ])('keeps llmContent as %s', (_, llmContent, expected) => {
    expect(toUpdatedToolOutput({ llmContent })).toEqual(expected);
  });

  it.each([
    ['null', null],
    ['an array', [{ llmContent: 'a' }]],
    ['a string', 'a'],
    ['an object without llmContent', { stdout: 'a' }],
    ['a number as llmContent', { llmContent: 1 }],
    ['a function call part', { llmContent: [{ functionCall: { name: 'x' } }] }],
    [
      'inline data without data',
      { llmContent: [{ inlineData: { mimeType: 'image/png' } }] },
    ],
  ])('is null for %s', (_, value) => {
    expect(toUpdatedToolOutput(value)).toBeNull();
  });
});
