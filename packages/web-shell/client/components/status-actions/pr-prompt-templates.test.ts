/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import type { PrSuggestionKind } from '../../utils/pr-suggestions';
import {
  countCodePoints,
  extractPrActionTemplates,
  extractPrRepoAndNumber,
  isValidPrActionTemplateKey,
  PR_ACTION_TEMPLATE_MAX_CODE_POINTS,
  PR_ACTION_VARIABLE_MAX_CODE_POINTS,
  PR_TEMPLATE_EVENT_KEYS,
  renderPrActionTemplate,
  resolvePrActionPrompt,
  serializePrActionTemplates,
  validatePrActionTemplate,
} from './pr-prompt-templates';

const PR_URL = 'https://github.com/QwenLM/qwen-code/pull/123';

describe('pr-prompt-templates key validation and extraction', () => {
  it('accepts default, PR transition event keys, and role-prefixed variants only', () => {
    expect(isValidPrActionTemplateKey('default')).toBe(true);
    expect(isValidPrActionTemplateKey('fix:default')).toBe(true);
    expect(isValidPrActionTemplateKey('review:default')).toBe(true);
    expect(isValidPrActionTemplateKey('verify:default')).toBe(true);
    for (const event of PR_TEMPLATE_EVENT_KEYS) {
      expect(isValidPrActionTemplateKey(event)).toBe(true);
      expect(isValidPrActionTemplateKey(`fix:${event}`)).toBe(true);
      expect(isValidPrActionTemplateKey(`review:${event}`)).toBe(true);
      expect(isValidPrActionTemplateKey(`verify:${event}`)).toBe(true);
    }
    for (const invalid of [
      '',
      'unknown_event',
      'admin:ci_failure',
      'fix:unknown_event',
      'fix:verify_failure',
      'fix:behind',
      '__proto__',
      'constructor',
      'prototype',
      'fix:__proto__',
      'review:constructor',
    ]) {
      expect(isValidPrActionTemplateKey(invalid)).toBe(false);
    }
  });
  it('drops invalid, empty, over-limit, and prototype keys when extracting and serializing', () => {
    const raw = JSON.parse(
      JSON.stringify({
        default: '  Handle %repo% #%pr%  ',
        'fix:ci_failure': 'Fix CI',
        empty: '   ',
        'fix:merge_conflict': '   ',
        unknown_key: 'Ignored',
        constructor: 'Polluted',
        prototype: 'Polluted',
        new_comment: 'a'.repeat(PR_ACTION_TEMPLATE_MAX_CODE_POINTS + 1),
      }),
    ) as Record<string, unknown>;
    Object.defineProperty(raw, '__proto__', {
      value: 'Polluted',
      enumerable: true,
    });
    const map = extractPrActionTemplates(raw);
    expect(Array.from(map.entries())).toEqual([
      ['default', 'Handle %repo% #%pr%'],
      ['fix:ci_failure', 'Fix CI'],
    ]);
    const serialized = serializePrActionTemplates(map, [
      ['__proto__', 'Bad'],
      ['constructor', 'Bad'],
      ['fix:ci_failure', undefined],
      ['new_comment', '  Read %sender% comment  '],
    ]);
    expect(serialized).toEqual({
      default: 'Handle %repo% #%pr%',
      new_comment: 'Read %sender% comment',
    });
    expect(Object.prototype.hasOwnProperty.call(serialized, '__proto__')).toBe(
      false,
    );
  });
  it('counts Unicode code points for astral characters', () => {
    const atLimit = '😀'.repeat(PR_ACTION_TEMPLATE_MAX_CODE_POINTS);
    expect(countCodePoints(atLimit)).toBe(PR_ACTION_TEMPLATE_MAX_CODE_POINTS);
    expect(validatePrActionTemplate(atLimit)).toBeUndefined();
    expect(validatePrActionTemplate(`${atLimit}😀`)).toBe('too_long');
    expect(validatePrActionTemplate('   \n\t  ')).toBe('empty');
  });
});

describe('extractPrRepoAndNumber & renderPrActionTemplate', () => {
  it('parses GitHub, Codeberg, and GitLab (including nested group) PR/MR URLs', () => {
    expect(extractPrRepoAndNumber(PR_URL)).toEqual({
      repo: 'QwenLM/qwen-code',
      pr: '123',
    });
    expect(
      extractPrRepoAndNumber(
        'https://gitlab.com/group/sub/repo/-/merge_requests/42/diffs',
      ),
    ).toEqual({
      repo: 'group/sub/repo',
      pr: '42',
    });
    expect(
      extractPrRepoAndNumber('https://codeberg.org/org/repo/pulls/7'),
    ).toEqual({
      repo: 'org/repo',
      pr: '7',
    });
    expect(extractPrRepoAndNumber('not-a-url')).toEqual({ repo: '', pr: '' });
  });
  it('substitutes known variables safely, keeps unknown/prototype/%title% literal, and sanitizes/caps %sender%', () => {
    const longSender = `alice\r\n\u0000\u001b[31m${'x'.repeat(250)}`;
    const { prompt: rendered, prNumberOffset } = renderPrActionTemplate(
      'Repo=%repo% #%pr% URL=%url% Event=%event% Role=%role% Sender=%sender% Pct=%% Unknown=%unknown% Title=%title% Proto=%constructor%/%toString%/%__proto__%',
      {
        repo: 'QwenLM/qwen-code',
        pr: '123',
        url: PR_URL,
        event: 'new_comment',
        sender: longSender,
        role: 'fix',
      },
    );
    expect(rendered).toContain('Repo=QwenLM/qwen-code #123');
    expect(prNumberOffset).toBe(rendered.indexOf('123'));
    expect(rendered).toContain(`URL=${PR_URL}`);
    expect(rendered).toContain('Event=new_comment Role=fix');
    expect(rendered).toContain('Pct=% Unknown=%unknown%');
    expect(rendered).toContain('Unknown=%unknown%');
    expect(rendered).toContain('Title=%title%');
    expect(rendered).toContain('Proto=%constructor%/%toString%/%__proto__%');
    expect(
      [...rendered].some((char) => {
        const code = char.charCodeAt(0);
        return code < 0x20 || (code >= 0x7f && code <= 0x9f);
      }),
    ).toBe(false);
    expect(rendered).toContain('[truncated]');
    const senderMatch = rendered.match(/Sender=(.+?) Pct=/);
    expect(senderMatch).not.toBeNull();
    expect(senderMatch![1]!.endsWith('[truncated]')).toBe(true);
    expect(
      countCodePoints(senderMatch![1]!.slice(0, -'[truncated]'.length)),
    ).toBe(PR_ACTION_VARIABLE_MAX_CODE_POINTS);
  });
});

describe('resolvePrActionPrompt resolution chains across all 10 PrSuggestionKind values', () => {
  it.each<[PrSuggestionKind, string, string]>([
    ['conflict', 'merge_conflict', 'fix:merge_conflict'],
    ['ci', 'ci_failure', 'fix:ci_failure'],
    ['changes', 'review_changes_requested', 'fix:review_changes_requested'],
    ['review', 'unresolved_review_threads', 'fix:unresolved_review_threads'],
  ])(
    'resolves %s through fix:<event> -> fix:default -> <event> -> default -> builtin',
    (kind, eventKey, roleKey) => {
      const builtIn = `BUILTIN:${kind}`;
      const fromRoleEvent = resolvePrActionPrompt({
        kind,
        prUrl: PR_URL,
        templates: extractPrActionTemplates({
          [roleKey]: `ROLE_EVENT:%repo%#%pr%:%event%:%role%`,
          [eventKey]: 'BARE_EVENT',
          'fix:default': 'FIX_DEFAULT',
          default: 'DEFAULT',
        }),
        builtInPrompt: builtIn,
      });
      expect(fromRoleEvent).toMatchObject({
        source: 'template',
        matchedKey: roleKey,
        templateKey: roleKey,
        rawTemplate: 'ROLE_EVENT:%repo%#%pr%:%event%:%role%',
        prompt: `ROLE_EVENT:QwenLM/qwen-code#123:${eventKey}:fix`,
      });
      const fromFixDefaultBeforeEvent = resolvePrActionPrompt({
        kind,
        prUrl: PR_URL,
        templates: extractPrActionTemplates({
          [eventKey]: 'BARE_EVENT',
          'fix:default': 'FIX_DEFAULT',
          default: 'DEFAULT',
        }),
        builtInPrompt: builtIn,
      });
      expect(fromFixDefaultBeforeEvent).toMatchObject({
        source: 'template',
        matchedKey: 'fix:default',
        templateKey: roleKey,
        prompt: 'FIX_DEFAULT',
      });
      const fromBareEvent = resolvePrActionPrompt({
        kind,
        prUrl: PR_URL,
        templates: extractPrActionTemplates({
          [eventKey]: 'BARE_EVENT',
          default: 'DEFAULT',
        }),
        builtInPrompt: builtIn,
      });
      expect(fromBareEvent).toMatchObject({
        source: 'template',
        matchedKey: eventKey,
        templateKey: roleKey,
        prompt: 'BARE_EVENT',
      });
      const fromDefault = resolvePrActionPrompt({
        kind,
        prUrl: PR_URL,
        templates: extractPrActionTemplates({
          default: 'DEFAULT',
        }),
        builtInPrompt: builtIn,
      });
      expect(fromDefault).toMatchObject({
        source: 'template',
        matchedKey: 'default',
        templateKey: roleKey,
        prompt: 'DEFAULT',
      });
      const fromBuiltIn = resolvePrActionPrompt({
        kind,
        prUrl: PR_URL,
        templates: extractPrActionTemplates({}),
        builtInPrompt: builtIn,
      });
      expect(fromBuiltIn).toMatchObject({
        source: 'builtin',
        templateKey: roleKey,
        prompt: builtIn,
      });
    },
  );
  it('resolves comment only from new_comment and never inherits default or fix:default', () => {
    const builtIn = 'READ_ONLY_COMMENT';
    const ignoredDefaults = resolvePrActionPrompt({
      kind: 'comment',
      prUrl: PR_URL,
      attention: {
        commentsStale: false,
        latestComment: {
          id: 'c1',
          author: 'reviewer1',
          createdAt: '2026-12-20T00:00:00Z',
        },
      },
      templates: extractPrActionTemplates({
        default: 'Push immediately',
        'fix:default': 'Fix and push immediately',
        'fix:new_comment': 'Fix comment and push',
      }),
      builtInPrompt: builtIn,
    });
    expect(ignoredDefaults).toMatchObject({
      source: 'builtin',
      templateKey: 'new_comment',
      prompt: builtIn,
    });
    const matched = resolvePrActionPrompt({
      kind: 'comment',
      prUrl: PR_URL,
      attention: {
        commentsStale: false,
        latestComment: {
          id: 'c1',
          author: 'reviewer1',
          createdAt: '2026-12-20T00:00:00Z',
        },
      },
      templates: extractPrActionTemplates({
        default: 'Push immediately',
        new_comment: 'Summarize comment by %sender% on %repo% #%pr% (%event%).',
      }),
      builtInPrompt: builtIn,
    });
    expect(matched).toMatchObject({
      source: 'template',
      matchedKey: 'new_comment',
      templateKey: 'new_comment',
      prompt:
        'Summarize comment by reviewer1 on QwenLM/qwen-code #123 (new_comment).',
    });
    // When commentsStale is true, %sender% is blanked rather than leaking stale data.
    const staleSender = resolvePrActionPrompt({
      kind: 'comment',
      prUrl: PR_URL,
      attention: {
        commentsStale: true,
        latestComment: {
          id: 'c1',
          author: 'stale-user',
          createdAt: '2026-12-20T00:00:00Z',
        },
      },
      templates: extractPrActionTemplates({
        new_comment: 'Sender=[%sender%]',
      }),
      builtInPrompt: builtIn,
    });
    expect(staleSender.prompt).toBe('Sender=[]');
  });
  it('resolves all through fix:default -> default -> builtin', () => {
    const builtIn = 'BUILTIN:all';
    expect(
      resolvePrActionPrompt({
        kind: 'all',
        prUrl: PR_URL,
        templates: extractPrActionTemplates({
          'fix:default': 'FIX_ALL:%repo%#%pr%',
          default: 'DEFAULT_ALL',
        }),
        builtInPrompt: builtIn,
      }),
    ).toMatchObject({
      source: 'template',
      matchedKey: 'fix:default',
      templateKey: 'fix:default',
      prompt: 'FIX_ALL:QwenLM/qwen-code#123',
    });
    expect(
      resolvePrActionPrompt({
        kind: 'all',
        prUrl: PR_URL,
        templates: extractPrActionTemplates({ default: 'DEFAULT_ALL' }),
        builtInPrompt: builtIn,
      }),
    ).toMatchObject({
      source: 'template',
      matchedKey: 'default',
      templateKey: 'fix:default',
      prompt: 'DEFAULT_ALL',
    });
    expect(
      resolvePrActionPrompt({
        kind: 'all',
        prUrl: PR_URL,
        templates: extractPrActionTemplates({}),
        builtInPrompt: builtIn,
      }),
    ).toMatchObject({
      source: 'builtin',
      templateKey: 'fix:default',
      prompt: builtIn,
    });
  });
  it.each<PrSuggestionKind>(['verify', 'behind', 'analyze', 'deep'])(
    'falls back cleanly to builtin with no templateKey for %s',
    (kind) => {
      const builtIn = `BUILTIN:${kind}`;
      const resolved = resolvePrActionPrompt({
        kind,
        prUrl: PR_URL,
        templates: extractPrActionTemplates({
          default: 'CUSTOM_DEFAULT',
          'fix:default': 'CUSTOM_FIX_DEFAULT',
          'verify:default': 'CUSTOM_VERIFY_DEFAULT',
        }),
        builtInPrompt: builtIn,
      });
      expect(resolved).toEqual({
        prompt: builtIn,
        source: 'builtin',
      });
      expect(resolved.templateKey).toBeUndefined();
    },
  );
});
