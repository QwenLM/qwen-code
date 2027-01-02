/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Config } from '@qwen-code/qwen-code-core';
import { t } from '../../i18n/index.js';
import { resolveContextSnapshot } from './contextCommand.js';

type Category =
  | 'systemPrompt'
  | 'builtinTools'
  | 'mcpTools'
  | 'skills'
  | 'startupContext'
  | 'instructionFiles'
  | 'memoryFiles';

interface Preview {
  category: Category;
  itemKey: string;
  title: string;
  format: 'markdown' | 'json' | 'text';
  estimatedTokens: number;
  content: string;
  note?: string;
  part?: string;
}

const MAX_BYTES = 256 * 1024;

export async function readContextUsageItem(
  config: Config,
  opts: {
    category: string;
    itemKey?: string;
    part?: string;
    maxBytes?: number;
  },
) {
  const item = await preview(config, opts.category, opts.itemKey, opts.part);
  if (!item) return undefined;
  const totalBytes = Buffer.byteLength(item.content);
  const limit = Math.min(MAX_BYTES, Math.max(1024, opts.maxBytes ?? MAX_BYTES));
  if (totalBytes <= limit) {
    return { ...item, byteLength: totalBytes, totalBytes, truncated: false };
  }
  // Buffer.write stops before the first incomplete UTF-8 code point.
  const buffer = Buffer.alloc(limit);
  const byteLength = buffer.write(item.content);
  return {
    ...item,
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
  part = 'all',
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
              section(t('Base system prompt'), base),
              section(t('Media guidance'), mediaGuidance),
              section(t('Appended system prompt'), appendPrompt),
              section('SessionStart', sessionStart),
            ]
              .filter(Boolean)
              .join('\n\n')
          : base;
      return {
        category,
        itemKey,
        title: t('System prompt'),
        format: 'markdown',
        content,
        estimatedTokens: tokens,
        note: t(
          'Instruction files and auto memory are shown and counted separately.',
        ),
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
      };
    }
    case 'memoryFiles': {
      if (itemKey !== 'auto-memory') return undefined;
      const { policy, catalog, tokens } = resolved.autoMemory;
      if (!tokens) return undefined;
      const content = [
        section(t('Auto-memory instructions'), policy),
        ...catalog.map(({ text, update, pending }) => {
          const heading = pending
            ? update
              ? t('Pending catalog update (next turn)')
              : t('Pending catalog snapshot (next turn)')
            : update
              ? t('Memory catalog update')
              : t('Memory catalog snapshot');
          return section(heading, text);
        }),
      ]
        .filter(Boolean)
        .join('\n\n');
      return {
        category,
        itemKey,
        title: t('Auto memory'),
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
      if (category !== 'skills' || itemKey === '__skill_tool__') {
        if (part !== 'all') return undefined;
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
        part === 'listing'
          ? []
          : resolved.skills.activeLoadedBodies.filter(
              (entry) => entry.name === itemKey,
            );
      const bodyTokens = matchingBodies.reduce(
        (sum, entry) => sum + entry.tokens,
        0,
      );
      const body = matchingBodies.map((entry) => entry.content).join('\n\n');
      if (part === 'body') {
        return body
          ? {
              category,
              itemKey,
              part,
              title: itemKey,
              format: 'markdown',
              content: body,
              estimatedTokens: bodyTokens,
            }
          : undefined;
      }
      const listing = resolved.skills.listing.byName.get(itemKey.toLowerCase());
      if (!listing && !body) return undefined;
      if (part === 'listing' && listing) {
        return {
          category,
          itemKey,
          part,
          title: itemKey,
          format: 'text',
          content: listing.content,
          estimatedTokens: listing.tokens,
        };
      }
      const content = [
        section(t('Skill listing'), listing?.content),
        section(
          t('Loaded body (~{{tokens}} tokens)', {
            tokens: String(bodyTokens),
          }),
          body,
        ),
      ]
        .filter(Boolean)
        .join('\n\n');
      return {
        category,
        itemKey,
        part,
        title: itemKey,
        format: 'markdown',
        content,
        estimatedTokens: (listing?.tokens ?? 0) + bodyTokens,
      };
    }
    default:
      return undefined;
  }
}
