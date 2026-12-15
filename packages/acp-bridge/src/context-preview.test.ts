/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import {
  CONTEXT_PREVIEW_KINDS,
  parseContextPreviewRequestParams,
} from './context-preview.js';

describe('parseContextPreviewRequestParams', () => {
  it('accepts valid skill, builtin_tool, and mcp_tool requests', () => {
    expect(
      parseContextPreviewRequestParams({ kind: 'skill', name: 'my-skill' }),
    ).toEqual({ ok: true, request: { kind: 'skill', name: 'my-skill' } });

    expect(
      parseContextPreviewRequestParams({
        kind: 'builtin_tool',
        name: 'read_file',
      }),
    ).toEqual({
      ok: true,
      request: { kind: 'builtin_tool', name: 'read_file' },
    });

    expect(
      parseContextPreviewRequestParams({
        kind: 'mcp_tool',
        name: 'docs__search',
      }),
    ).toEqual({
      ok: true,
      request: { kind: 'mcp_tool', name: 'docs__search' },
    });
  });

  it('accepts auto_memory catalog and valid scoped entry requests', () => {
    expect(parseContextPreviewRequestParams({ kind: 'auto_memory' })).toEqual({
      ok: true,
      request: { kind: 'auto_memory' },
    });

    expect(
      parseContextPreviewRequestParams({
        kind: 'auto_memory',
        scope: 'project',
        entry: 'feedback/rule.md',
      }),
    ).toEqual({
      ok: true,
      request: {
        kind: 'auto_memory',
        scope: 'project',
        entry: 'feedback/rule.md',
      },
    });
  });

  it('rejects unknown kinds and missing/invalid names', () => {
    expect(
      parseContextPreviewRequestParams({ kind: 'file', name: '/etc/passwd' })
        .ok,
    ).toBe(false);
    expect(parseContextPreviewRequestParams({ kind: 'skill' }).ok).toBe(false);
    expect(
      parseContextPreviewRequestParams({ kind: 'skill', name: '   ' }).ok,
    ).toBe(false);
    expect(
      parseContextPreviewRequestParams({
        kind: 'builtin_tool',
        name: 'a\0b',
      }).ok,
    ).toBe(false);
    expect(
      parseContextPreviewRequestParams({
        kind: 'mcp_tool',
        name: 'x'.repeat(257),
      }).ok,
    ).toBe(false);
    expect(CONTEXT_PREVIEW_KINDS).toEqual([
      'skill',
      'builtin_tool',
      'mcp_tool',
      'auto_memory',
    ]);
  });

  it('rejects arbitrary paths, traversal, and half-specified auto_memory drilldowns', () => {
    const invalidEntries = [
      '/etc/passwd',
      '../secret.md',
      'feedback/../../etc/passwd',
      'feedback/./rule.md',
      'feedback\\rule.md',
      'C:/Windows/win.ini',
      'feedback//rule.md',
      'feedback/rule\0.md',
    ];
    for (const entry of invalidEntries) {
      expect(
        parseContextPreviewRequestParams({
          kind: 'auto_memory',
          scope: 'project',
          entry,
        }).ok,
        `expected rejection for ${entry}`,
      ).toBe(false);
    }

    expect(
      parseContextPreviewRequestParams({
        kind: 'auto_memory',
        scope: 'project',
      }).ok,
    ).toBe(false);
    expect(
      parseContextPreviewRequestParams({
        kind: 'auto_memory',
        entry: 'feedback/rule.md',
      }).ok,
    ).toBe(false);
    expect(
      parseContextPreviewRequestParams({
        kind: 'auto_memory',
        scope: 'global',
        entry: 'feedback/rule.md',
      }).ok,
    ).toBe(false);
  });
});
