/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Config } from '@qwen-code/qwen-code-core';
import { resolveContextSnapshot } from './contextCommand.js';
import { readContextMessagePreview } from './context-messages.js';

type Category =
  | 'systemPrompt'
  | 'builtinTools'
  | 'mcpTools'
  | 'skills'
  | 'startupContext'
  | 'instructionFiles'
  | 'memoryFiles'
  | 'messages';

interface Preview {
  category: Category;
  itemKey: string;
  title: string;
  subtitle?: string;
  format: 'markdown' | 'json' | 'text';
  estimatedTokens: number;
  content: string;
  note?: string;
  part?: string;
  absolutePath?: string;
  truncated?: boolean;
}

const MAX_BYTES = 256 * 1024;

export async function readContextUsageItem(
  config: Config,
  opts: {
    category: string;
    itemKey?: string;
    part?: string;
    maxBytes?: number;
    snapshotRevision?: string;
  },
) {
  const item = await preview(
    config,
    opts.category,
    opts.itemKey,
    opts.part,
    opts.snapshotRevision,
  );
  if (!item) return undefined;
  const elided = item.truncated === true;
  const { truncated: _truncated, ...publicItem } = item;
  const totalBytes = Buffer.byteLength(item.content);
  const limit = Math.min(MAX_BYTES, Math.max(1024, opts.maxBytes ?? MAX_BYTES));
  if (totalBytes <= limit) {
    return {
      ...publicItem,
      byteLength: totalBytes,
      // The sanitizer elided part of the payload; exact original bytes are
      // unknown, so report at least one omitted byte rather than walking it.
      totalBytes: elided ? totalBytes + 1 : totalBytes,
      truncated: elided,
    };
  }
  // Buffer.write stops before the first incomplete UTF-8 code point.
  const buffer = Buffer.alloc(limit);
  const byteLength = buffer.write(item.content);
  return {
    ...publicItem,
    content: buffer.toString('utf8', 0, byteLength),
    byteLength,
    totalBytes,
    truncated: true,
  };
}

function section(label: string, text?: string) {
  return text ? `## ${label}\n\n${text}` : '';
}

async function preview(
  config: Config,
  category: string,
  itemKey = category === 'systemPrompt' ? 'base' : '',
  part?: string,
  snapshotRevision?: string,
): Promise<Preview | undefined> {
  const resolved = await resolveContextSnapshot(config);
  switch (category) {
    case 'systemPrompt': {
      if (itemKey !== 'base') return undefined;
      const {
        base,
        mediaGuidance,
        appendPrompt,
        sessionStart,
        content: rawContent,
        tokens,
        isSnapshot,
      } = resolved.systemPrompt;
      const content = isSnapshot
        ? rawContent
        : mediaGuidance || appendPrompt || sessionStart
          ? [
              section('Base system prompt', base),
              section('Media guidance', mediaGuidance),
              section('Appended system prompt', appendPrompt),
              section('SessionStart', sessionStart),
            ]
              .filter(Boolean)
              .join('\n\n')
          : base;
      return {
        category,
        itemKey,
        title: 'System prompt',
        format: 'markdown',
        content,
        estimatedTokens: tokens,
        note: 'Instruction files and auto memory are shown and counted separately.',
      };
    }
    case 'instructionFiles': {
      const file = resolved.instructionFiles.find(
        (entry) => entry.detail.key === itemKey,
      );
      if (!file) return undefined;
      return {
        category,
        itemKey,
        title: file.detail.path,
        format: 'markdown',
        content: file.content,
        estimatedTokens: file.detail.tokens,
        absolutePath: file.detail.absolutePath,
      };
    }
    case 'memoryFiles': {
      if (itemKey !== 'auto-memory') return undefined;
      const { policy, catalog, tokens } = resolved.autoMemory;
      if (!tokens) return undefined;
      const content = [
        section('Auto-memory instructions', policy),
        ...catalog.map(({ text, update, pending }) => {
          const kind = update ? 'update' : 'snapshot';
          return section(
            pending
              ? `Pending catalog ${kind} (next turn)`
              : `Memory catalog ${kind}`,
            text,
          );
        }),
      ]
        .filter(Boolean)
        .join('\n\n');
      return {
        category,
        itemKey,
        title: 'Auto memory',
        format: 'markdown',
        content,
        estimatedTokens: tokens,
      };
    }
    case 'startupContext': {
      const row = resolved.startupContextItems.find(
        (item) => item.detail.key === itemKey,
      );
      if (!row) return undefined;
      return {
        category,
        itemKey,
        title: row.detail.label,
        format: 'text',
        content: row.content,
        estimatedTokens: row.detail.tokens,
      };
    }
    case 'builtinTools':
    case 'mcpTools':
    case 'skills': {
      const skillPart = part ?? 'all';
      if (category !== 'skills' || itemKey === '__skill_tool__') {
        if (skillPart !== 'all') return undefined;
        const tool = resolved.tools.entries.find(
          (entry) =>
            entry.category === category &&
            (category === 'skills' || entry.name === itemKey),
        );
        if (!tool) return undefined;
        return {
          category,
          itemKey,
          title: tool.name,
          format: 'json',
          content: JSON.stringify(tool.declaration, null, 2),
          estimatedTokens: tool.tokens,
        };
      }
      const matchingBodies =
        skillPart === 'listing'
          ? []
          : resolved.skills.activeLoadedBodies.filter(
              (entry) => entry.name === itemKey,
            );
      const bodyTokens = matchingBodies.reduce(
        (sum, entry) => sum + entry.tokens,
        0,
      );
      const body = matchingBodies.map((entry) => entry.content).join('\n\n');
      if (skillPart === 'body') {
        return body
          ? {
              category,
              itemKey,
              part: skillPart,
              title: itemKey,
              format: 'markdown',
              content: body,
              estimatedTokens: bodyTokens,
            }
          : undefined;
      }
      const listing = resolved.skills.listing.byName.get(itemKey.toLowerCase());
      if (!listing && !body) return undefined;
      if (skillPart === 'listing' && listing) {
        return {
          category,
          itemKey,
          part: skillPart,
          title: itemKey,
          format: 'text',
          content: listing.content,
          estimatedTokens: listing.tokens,
        };
      }
      const content = [
        section('Skill listing', listing?.content),
        section(`Loaded body (~${bodyTokens} tokens)`, body),
      ]
        .filter(Boolean)
        .join('\n\n');
      return {
        category,
        itemKey,
        part: skillPart,
        title: itemKey,
        format: 'markdown',
        content,
        estimatedTokens: (listing?.tokens ?? 0) + bodyTokens,
      };
    }
    case 'messages':
      return readContextMessagePreview(
        resolved,
        itemKey || undefined,
        part,
        snapshotRevision,
      );
    default:
      return undefined;
  }
}
