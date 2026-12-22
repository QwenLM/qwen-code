/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, vi } from 'vitest';
import yargs from 'yargs';
import { reviewCommand, reviewDelegation } from './review.js';

const stdout = vi.hoisted(() => vi.fn());
const read = vi.hoisted(() => vi.fn());
vi.mock('node:fs/promises', () => ({ readFile: read }));
vi.mock('@qwen-code/serve/support/utils/stdioHelpers.js', () => ({
  writeStdoutLine: stdout,
}));

const tool = (name: string) => ({ name, inputSchema: { type: 'object' } });
const before = {
  server: 'docs',
  tools: ['read', 'search', 'export', 'old'].map(tool),
};
const after = {
  server: 'docs',
  tools: [
    tool('export'),
    tool('new'),
    tool('read'),
    { ...tool('search'), description: 'Updated' },
  ],
};
const input = {
  before,
  after,
  parent: ['read', 'search', 'new'],
  delegated: ['old', 'new', 'read', 'search', 'export'],
};

describe('mcp review', () => {
  it('reviews only delegated names and does not print tool definitions', async () => {
    read.mockResolvedValueOnce(JSON.stringify(input));
    await yargs([])
      .exitProcess(false)
      .strict()
      .command(reviewCommand)
      .parseAsync(['review', 'scope.json']);
    expect(read).toHaveBeenCalledWith('scope.json', 'utf8');
    expect(JSON.parse(stdout.mock.calls[0][0])).toEqual({
      server: 'docs',
      review: [
        { tool: 'old', decision: 'removed' },
        { tool: 'new', decision: 'unreviewed' },
        { tool: 'read', decision: 'unchanged' },
        { tool: 'search', decision: 'definition-changed' },
        { tool: 'export', decision: 'parent-revoked' },
      ],
    });
  });

  it('compares schemas and ignores object key order', () => {
    const check = (schema: object) =>
      reviewDelegation({
        ...input,
        delegated: ['read'],
        after: { ...after, tools: [{ inputSchema: schema, name: 'read' }] },
      }).review[0].decision;
    expect(check({ type: 'object' })).toBe('unchanged');
    expect(
      check({ type: 'object', properties: { limit: { type: 'integer' } } }),
    ).toBe('definition-changed');
  });

  it.each([
    { ...after, server: 'other' },
    { ...after, nextCursor: 'more' },
    { ...after, tools: [tool('read'), tool('read')] },
    { ...after, tools: [{ name: 'read' }] },
  ])('rejects ambiguous or incomplete snapshots', (bad) => {
    expect(() => reviewDelegation({ ...input, after: bad })).toThrow();
  });

  it('requires an explicit parent list', () => {
    expect(() => reviewDelegation({ ...input, parent: undefined })).toThrow();
    expect(
      reviewDelegation({ ...input, parent: [], delegated: ['read'] }).review[0]
        .decision,
    ).toBe('parent-revoked');
  });
});
