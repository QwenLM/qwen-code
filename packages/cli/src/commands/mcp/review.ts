/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { readFile } from 'node:fs/promises';
import { isDeepStrictEqual } from 'node:util';
import type { CommandModule } from 'yargs';
import { z } from 'zod';
import { writeStdoutLine } from '../../utils/stdioHelpers.js';

const name = z
  .string()
  .min(1)
  .refine((s) => !/\s/.test(s));
const names = z
  .array(name)
  .refine((items) => new Set(items).size === items.length);
const snapshot = z.object({
  server: name,
  nextCursor: z.never().optional(),
  tools: z
    .array(
      z.looseObject({
        name,
        inputSchema: z.looseObject({ type: z.literal('object') }),
      }),
    )
    .refine(
      (tools) => new Set(tools.map((tool) => tool.name)).size === tools.length,
    ),
});

const reviewInput = z.object({
  before: snapshot,
  after: snapshot,
  parent: names,
  delegated: names,
});

export function reviewDelegation(input: unknown) {
  const parsed = reviewInput.safeParse(input);
  if (!parsed.success) {
    const path = parsed.error.issues[0]?.path.join('.');
    throw new Error(
      `Invalid MCP review input at ${path || 'root'}. Provide complete lists and unique names.`,
    );
  }
  const { before, after, parent, delegated } = parsed.data;
  if (before.server !== after.server)
    throw new Error('Both snapshots must identify the same MCP server.');
  const previous = new Map(before.tools.map((t) => [t.name, t]));
  const current = new Map(after.tools.map((t) => [t.name, t]));
  const allowed = new Set(parent);
  const review = delegated.map((tool) => {
    const old = previous.get(tool);
    const next = current.get(tool);
    if (!next) return { tool, decision: 'removed' };
    if (!allowed.has(tool)) return { tool, decision: 'parent-revoked' };
    if (!old) return { tool, decision: 'unreviewed' };
    return {
      tool,
      decision: isDeepStrictEqual(old, next)
        ? 'unchanged'
        : 'definition-changed',
    };
  });
  return { server: before.server, review };
}

export const reviewCommand: CommandModule = {
  command: 'review <file>',
  describe: 'Compare two saved MCP tool lists against a delegation (offline)',
  builder: (yargs) =>
    yargs.positional('file', {
      type: 'string',
      describe: 'Path to a JSON review file',
      demandOption: true,
    }),
  handler: async (argv) => {
    const text = await readFile(argv['file'] as string, 'utf8');
    let input: unknown;
    try {
      input = JSON.parse(text);
    } catch {
      throw new Error('Expected a JSON review file.');
    }
    writeStdoutLine(JSON.stringify(reviewDelegation(input), null, 2));
  },
};
