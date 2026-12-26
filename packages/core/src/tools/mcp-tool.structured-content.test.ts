/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { CallableTool, Part } from '@google/genai';
import type { Config } from '../config/config.js';
import {
  getCodeModeResultProjection,
  runWithToolCallSource,
} from '../code-mode/tool-call-runtime.js';
import { DiscoveredMCPTool, type McpDirectClient } from './mcp-tool.js';

const serverName = 'mock-mcp-server';
const serverToolName = 'actual-server-tool-name';
const inputSchema = {
  type: 'object',
  properties: { param: { type: 'string' } },
  required: ['param'],
};

function makeTool(
  client: McpDirectClient,
  config?: unknown,
): DiscoveredMCPTool {
  const callable = {
    tool: vi.fn(),
    callTool: vi.fn(),
  } as unknown as CallableTool;
  return new DiscoveredMCPTool(
    callable,
    serverName,
    serverToolName,
    'A test MCP tool.',
    inputSchema,
    true,
    undefined,
    config as Config | undefined,
    client,
  );
}

function exec(tool: DiscoveredMCPTool) {
  return tool.build({ param: 'test' }).execute(new AbortController().signal);
}

function textClient(text: string, structuredContent: unknown): McpDirectClient {
  return {
    callTool: vi.fn(async () => ({
      content: [{ type: 'text', text }],
      structuredContent,
    })),
  };
}

describe('MCP structured content deduplication', () => {
  it('deduplicates semantically equal compatibility JSON with different escaping and key order', async () => {
    const structuredContent = {
      url: 'https://example.com/a?x=1&y=2',
      tag: '<a>',
    };
    const compatibilityText =
      '{ "tag": "\\u003ca\\u003e", "url": "https://example.com/a?x=1\\u0026y=2" }';
    const client = textClient(compatibilityText, structuredContent);

    const canonicalText = JSON.stringify(structuredContent);
    const result = await exec(makeTool(client));
    expect(result.llmContent).toEqual([{ text: canonicalText }]);
    expect(result.returnDisplay).toBe(canonicalText);

    const nested = await runWithToolCallSource({ kind: 'code_mode' }, () =>
      exec(makeTool(client)),
    );
    expect(nested.llmContent).toEqual([{ text: canonicalText }]);
    expect(nested.codeModeData).toStrictEqual({ structuredContent });
    const nestedText = (nested.llmContent as Part[])
      .map((part) => part.text ?? '')
      .join('\n');
    expect(getCodeModeResultProjection(nested)!(nestedText)).toEqual({
      output: nestedText,
      structuredContent,
    });
  });

  it('keeps distinct or malformed text and does not semantically match null or primitives', async () => {
    const structuredContent = { count: 2 };
    const summary = await exec(
      makeTool(textClient('Summary', structuredContent)),
    );
    expect(summary.llmContent).toEqual([
      { text: '{"count":2}' },
      { text: 'Summary' },
    ]);

    for (const text of ['{"count":3}', '{"count":', '"text"']) {
      const result = await exec(makeTool(textClient(text, structuredContent)));
      expect(result.llmContent).toEqual([{ text: '{"count":2}' }, { text }]);
    }

    const nullResult = await exec(makeTool(textClient(' null ', null)));
    expect(nullResult.llmContent).toEqual([
      { text: 'null' },
      { text: ' null ' },
    ]);

    const primitiveResult = await exec(makeTool(textClient(' 42 ', 42)));
    expect(primitiveResult.llmContent).toEqual([
      { text: '42' },
      { text: ' 42 ' },
    ]);
  });

  it('removes a semantic duplicate anywhere in a multi-part response while preserving non-text parts', async () => {
    const structuredContent = { count: 2 };
    const client: McpDirectClient = {
      callTool: vi.fn(async () => ({
        content: [
          { type: 'text', text: 'Report ready' },
          { type: 'image', data: 'AAAA', mimeType: 'image/png' },
          { type: 'text', text: '{ "count": 2 }' },
        ],
        structuredContent,
      })),
    };

    const result = await exec(makeTool(client));
    const parts = result.llmContent as Part[];
    expect(parts).toHaveLength(4);
    expect(parts[0]).toEqual({ text: '{"count":2}' });
    expect(parts[1]).toEqual({ text: 'Report ready' });
    expect(
      parts.filter(
        (part) => part.text !== undefined && part.text.includes('count'),
      ),
    ).toHaveLength(1);
    expect(parts).toContainEqual({
      inlineData: { mimeType: 'image/png', data: 'AAAA' },
    });
  });

  it('keeps code mode data for a surviving semantic duplicate and marks truncation when the text is cut', async () => {
    const tempDir = fs.mkdtempSync(
      path.join(os.tmpdir(), 'qwen-mcp-structured-'),
    );
    const config = {
      getTruncateToolOutputThreshold: () => 1000,
      getTruncateToolOutputLines: () => 50,
      getUsageStatisticsEnabled: () => false,
      storage: { getProjectTempDir: () => tempDir },
      isTrustedFolder: () => true,
    };
    try {
      const structuredContent = { log: '<&>'.repeat(30_000) };
      const compatibilityText = JSON.stringify(structuredContent)
        .replace(/&/g, '\\u0026')
        .replace(/</g, '\\u003c')
        .replace(/>/g, '\\u003e');
      expect(compatibilityText.length).toBeGreaterThan(500_000);
      const client = textClient(compatibilityText, structuredContent);

      const canonicalText = JSON.stringify(structuredContent);
      const result = await runWithToolCallSource({ kind: 'code_mode' }, () =>
        exec(makeTool(client, config)),
      );
      expect(result.codeModeData).toStrictEqual({ structuredContent });
      expect(result.llmContent).toEqual([{ text: canonicalText }]);
      expect(
        (result.llmContent as Part[]).some(
          (part) => part.text === compatibilityText,
        ),
      ).toBe(false);

      const hugeStructured = { log: 'a'.repeat(510_000) };
      const huge = await runWithToolCallSource({ kind: 'code_mode' }, () =>
        exec(
          makeTool(
            textClient(JSON.stringify(hugeStructured), hugeStructured),
            config,
          ),
        ),
      );
      expect(huge.codeModeData).toStrictEqual({
        structuredContent: undefined,
        truncated: true,
      });

      const smallStructured = { count: 2 };
      const small = await runWithToolCallSource({ kind: 'code_mode' }, () =>
        exec(makeTool(textClient('{ "count": 2 }', smallStructured), config)),
      );
      expect(small.codeModeData).toStrictEqual({
        structuredContent: smallStructured,
      });
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });
});
