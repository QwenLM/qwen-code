/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, vi, afterEach } from 'vitest';
import {
  DEFAULT_MAX_MCP_DESCRIPTION_LENGTH,
  DEFAULT_MAX_MCP_DYNAMIC_DESCRIPTION_LENGTH,
  DEFAULT_MAX_MCP_INSTRUCTIONS_LENGTH,
  DEFAULT_MAX_MCP_INSTRUCTIONS_TOTAL_LENGTH,
  MCP_INSTRUCTIONS_TRUNCATION_SUFFIX,
  formatMcpInstructionBlocks,
  resolveMaxMcpDescriptionLength,
  resolveMaxMcpDynamicDescriptionLength,
  resolveMaxMcpInstructionsLength,
  resolveMcpInstructionsDeltaBudget,
  truncateMcpServerInstructions,
  truncateMcpToolDescription,
} from './mcp-instructions-budget.js';
import { ENV_MAX_MCP_DESCRIPTION_LENGTH } from '../config/brand.js';
import { runLogger } from '../utils/runLogger.js';

describe('resolveMaxMcpInstructionsLength', () => {
  let savedEnv: string | undefined;

  afterEach(() => {
    if (savedEnv === undefined) delete process.env[ENV_MAX_MCP_DESCRIPTION_LENGTH];
    else process.env[ENV_MAX_MCP_DESCRIPTION_LENGTH] = savedEnv;
  });

  it('defaults to 4096 (upfront/instructions) and 16384 (dynamic), and env override replaces both', () => {
    savedEnv = process.env[ENV_MAX_MCP_DESCRIPTION_LENGTH];
    delete process.env[ENV_MAX_MCP_DESCRIPTION_LENGTH];
    expect(resolveMaxMcpInstructionsLength()).toBe(4_096);
    expect(resolveMaxMcpDescriptionLength()).toBe(
      DEFAULT_MAX_MCP_DESCRIPTION_LENGTH,
    );
    expect(resolveMaxMcpDynamicDescriptionLength()).toBe(
      DEFAULT_MAX_MCP_DYNAMIC_DESCRIPTION_LENGTH,
    );

    process.env[ENV_MAX_MCP_DESCRIPTION_LENGTH] = '2048';
    expect(resolveMaxMcpInstructionsLength()).toBe(2048);
    expect(resolveMaxMcpDescriptionLength()).toBe(2048);
    expect(resolveMaxMcpDynamicDescriptionLength()).toBe(2048);
    expect(resolveMaxMcpInstructionsLength('8192')).toBe(8192);
    expect(resolveMaxMcpDynamicDescriptionLength('8192')).toBe(8192);
  });

  it.each(['', '0', '-100', 'abc', '12.5'])(
    'falls back to respective defaults for invalid value %j',
    (invalid) => {
      expect(resolveMaxMcpInstructionsLength(invalid)).toBe(
        DEFAULT_MAX_MCP_INSTRUCTIONS_LENGTH,
      );
      expect(resolveMaxMcpDynamicDescriptionLength(invalid)).toBe(
        DEFAULT_MAX_MCP_DYNAMIC_DESCRIPTION_LENGTH,
      );
    },
  );
});

describe('truncateMcpServerInstructions', () => {
  it('returns text unchanged when within limit', () => {
    const text = 'Call xmind_whoami first.';
    expect(truncateMcpServerInstructions(text, 100, 'Xmind')).toEqual({
      text,
      truncated: false,
    });
  });

  it('head-truncates directly to maxLength (including suffix) without discarding trailing 20% at newlines, and logs', () => {
    const logSpy = vi.spyOn(runLogger, 'log');
    const line1 = 'Rule 1: ' + 'x'.repeat(80);
    const line2 = 'Rule 2: ' + 'y'.repeat(40);
    const limit = line1.length + 10 + MCP_INSTRUCTIONS_TRUNCATION_SUFFIX.length;
    const full = `${line1}\n${line2}`;
    const result = truncateMcpServerInstructions(full, limit, 'Xmind');

    expect(result.truncated).toBe(true);
    expect(result.text.length).toBe(limit);
    expect(result.text).toBe(
      `${full.slice(0, limit - MCP_INSTRUCTIONS_TRUNCATION_SUFFIX.length)}${MCP_INSTRUCTIONS_TRUNCATION_SUFFIX}`,
    );
    expect(logSpy).toHaveBeenCalledWith(
      expect.stringContaining('Server instructions truncated for "Xmind"'),
    );
    logSpy.mockRestore();
  });

  it('does not split a UTF-16 surrogate pair', () => {
    const prefix = 'a'.repeat(10);
    const text = prefix + '😀'.repeat(30);
    const limit = prefix.length + 3 + MCP_INSTRUCTIONS_TRUNCATION_SUFFIX.length;
    const result = truncateMcpServerInstructions(text, limit, 'emoji-srv');

    expect(result.text.length).toBeLessThanOrEqual(limit);
    const head = result.text.slice(
      0,
      result.text.length - MCP_INSTRUCTIONS_TRUNCATION_SUFFIX.length,
    );
    const lastCode = head.charCodeAt(head.length - 1);
    expect(lastCode < 0xd800 || lastCode > 0xdbff).toBe(true);
  });

  it('truncateMcpToolDescription caps within limit and logs tool label', () => {
    const logSpy = vi.spyOn(runLogger, 'log');
    const result = truncateMcpToolDescription(
      'x'.repeat(120),
      60,
      'docs/search',
    );
    expect(result.truncated).toBe(true);
    expect(result.text.length).toBeLessThanOrEqual(60);
    expect(result.text.endsWith(MCP_INSTRUCTIONS_TRUNCATION_SUFFIX)).toBe(true);
    expect(logSpy).toHaveBeenCalledWith(
      expect.stringContaining('Tool description truncated for "docs/search"'),
    );
    logSpy.mockRestore();
  });
});

describe('formatMcpInstructionBlocks', () => {
  it('keeps servers with identical bodies separate and sorts deterministically', () => {
    const body = 'The GitHub MCP Server provides tools...';
    const formatted = formatMcpInstructionBlocks([
      { serverName: 'plugin:github-mcp-test:GitHub', instructions: body },
      { serverName: 'GitHub', instructions: body },
    ]);

    expect(formatted.serverNames).toEqual([
      'GitHub',
      'plugin:github-mcp-test:GitHub',
    ]);
    expect(formatted.blocks).toEqual([
      `## GitHub\n${body}`,
      `## plugin:github-mcp-test:GitHub\n${body}`,
    ]);
  });

  it('applies per-server cap and fair-share + surplus reclamation under total budget', () => {
    const shortBody = 'Short guidance for aliding.';
    const formatted = formatMcpInstructionBlocks(
      [
        { serverName: 'aliding', instructions: shortBody },
        { serverName: 'srv-a', instructions: 'A'.repeat(6_000) },
        { serverName: 'srv-b', instructions: 'B'.repeat(6_000) },
        { serverName: 'srv-c', instructions: 'C'.repeat(6_000) },
      ],
      {
        perServerLimit: DEFAULT_MAX_MCP_INSTRUCTIONS_LENGTH,
        totalBudget: DEFAULT_MAX_MCP_INSTRUCTIONS_TOTAL_LENGTH,
      },
    );

    expect(formatted.blocks.join('\n\n').length).toBeLessThanOrEqual(
      DEFAULT_MAX_MCP_INSTRUCTIONS_TOTAL_LENGTH,
    );
    expect(formatted.blocks[0]).toBe(`## aliding\n${shortBody}`);
    for (const idx of [1, 2, 3]) {
      expect(formatted.blocks[idx].length).toBeGreaterThan(2_500);
      expect(
        formatted.blocks[idx].endsWith(MCP_INSTRUCTIONS_TRUNCATION_SUFFIX),
      ).toBe(true);
    }
  });

  it('truncates each group at most once so near-boundary total budgets never garble the suffix', () => {
    // 2 servers whose perServerLimit (100) slightly exceeds half of totalBudget (220 - overhead)
    const formatted = formatMcpInstructionBlocks(
      [
        { serverName: 'a', instructions: 'A'.repeat(200) },
        { serverName: 'b', instructions: 'B'.repeat(200) },
      ],
      { perServerLimit: 100, totalBudget: 205 },
    );

    for (const block of formatted.blocks) {
      const matches = block.match(/\[truncated\]/g) ?? [];
      expect(matches).toHaveLength(1);
      expect(block).not.toContain('... [trunc\n');
    }
  });

  it('delivers only fitting prefix servers and omits trailing ones from serverNames when budget cannot fit all groups', () => {
    const entries = Array.from({ length: 20 }, (_, i) => ({
      serverName: `long-mcp-server-name-${String(i).padStart(2, '0')}`,
      instructions: `Rule for server ${i}`,
    }));

    const formatted = formatMcpInstructionBlocks(entries, {
      perServerLimit: 100,
      totalBudget: 120,
    });

    const rendered = formatted.blocks.join('\n\n');
    expect(rendered.length).toBeLessThanOrEqual(120);
    // 预算 120 可容纳第 1 个 Server + 省略提示，其余 19 个未交付 Server 不得被记入 serverNames
    expect(formatted.serverNames).toEqual(['long-mcp-server-name-00']);
    expect(rendered).toContain('## long-mcp-server-name-00\nRule for server 0');
    expect(rendered).toContain(
      '... 19 server(s) omitted due to instructions budget',
    );
  });

  it('returns empty serverNames with a bounded summary when even one heading exceeds totalBudget', () => {
    const entries = [
      {
        serverName: 'long-mcp-server-name-00',
        instructions: 'Rule for server 0',
      },
    ];

    const formatted = formatMcpInstructionBlocks(entries, {
      perServerLimit: 20,
      totalBudget: 25,
    });

    const rendered = formatted.blocks.join('\n\n');
    expect(rendered.length).toBeLessThanOrEqual(25);
    expect(formatted.serverNames).toEqual([]);
  });

  it('respects explicit totalBudget smaller than default perServerLimit and preserves full single-server body when perServerLimit is raised above 10000', () => {
    const smallCap = formatMcpInstructionBlocks(
      [{ serverName: 'srv', instructions: 'X'.repeat(1_000) }],
      { totalBudget: 200 },
    );
    expect(smallCap.blocks.join('\n\n').length).toBeLessThanOrEqual(200);

    const raisedEntries = [
      { serverName: 'GitHub', instructions: 'G'.repeat(15_000) },
    ];
    const raised = formatMcpInstructionBlocks(raisedEntries, {
      perServerLimit: 15_000,
      totalBudget: resolveMcpInstructionsDeltaBudget(raisedEntries, 15_000),
    });
    expect(raised.blocks).toEqual([`## GitHub\n${'G'.repeat(15_000)}`]);
  });
});
