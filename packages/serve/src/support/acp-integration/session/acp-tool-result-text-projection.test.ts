/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { Buffer } from 'node:buffer';
import type { ShellResultDisplay } from '@qwen-code/qwen-code-core/utils/shell-result.js';
import type { SessionUpdate } from '@agentclientprotocol/sdk';
import { describe, expect, it } from 'vitest';
import {
  ACP_TOOL_RESULT_TEXT_JSON_BYTE_BUDGET,
  ACP_TOOL_RESULT_TEXT_TRUNCATION_MARKER,
  projectAcpToolResultUpdate,
} from './acp-tool-result-text-projection.js';

function textBlock(text: string) {
  return { type: 'content', content: { type: 'text', text } } as const;
}

function toolUpdate(
  content: unknown,
  rawOutput?: unknown,
  meta: Record<string, unknown> = { toolName: 'read_file' },
): SessionUpdate {
  return {
    sessionUpdate: 'tool_call_update',
    toolCallId: 'call-1',
    status: 'completed',
    content,
    ...(rawOutput === undefined ? {} : { rawOutput }),
    _meta: meta,
  } as unknown as SessionUpdate;
}

function asRecord(update: SessionUpdate): Record<string, unknown> {
  return update as unknown as Record<string, unknown>;
}

function contentTexts(update: SessionUpdate): string[] {
  return (
    asRecord(update)['content'] as Array<{
      content: { text: string };
    }>
  ).map((block) => block.content.text);
}

function jsonBytes(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value), 'utf8');
}

describe('ACP tool-result text projection', () => {
  it.each(['😀', '\n\t"\\\u0000'])(
    'bounds structured shell results in JSON bytes while preserving metadata: %j',
    (unit) => {
      const output = `HEAD-${unit.repeat(50_000)}-TAIL`;
      const rawOutput: ShellResultDisplay = {
        type: 'shell_result',
        version: 1,
        text: output,
        output,
        directory: '/workspace/项目',
        exitCode: 137,
        signal: 9,
        pid: 42,
        error: `ERROR-${unit.repeat(40_000)}-END`,
        outcome: 'timed_out',
        notices: ['Foreground command timed out', output],
        truncated: false,
        outputFiles: ['/tmp/shell-output.log'],
      };
      const meta = { toolName: 'run_shell_command', custom: 'preserved' };
      const update = {
        ...toolUpdate([textBlock(output)], rawOutput, meta),
        status: 'failed' as const,
      };
      const projected = projectAcpToolResultUpdate(update);
      const result = asRecord(projected)['rawOutput'] as ShellResultDisplay;

      expect(jsonBytes(result)).toBeLessThanOrEqual(
        ACP_TOOL_RESULT_TEXT_JSON_BYTE_BUDGET,
      );
      expect(jsonBytes(asRecord(projected)['content'])).toBeLessThanOrEqual(
        ACP_TOOL_RESULT_TEXT_JSON_BYTE_BUDGET,
      );
      expect(asRecord(projected)['status']).toBe('failed');
      expect(projected._meta).toEqual(meta);
      expect(result).toMatchObject({
        type: 'shell_result',
        version: 1,
        directory: rawOutput.directory,
        exitCode: 137,
        signal: 9,
        pid: 42,
        outcome: 'timed_out',
        truncated: true,
        outputFiles: ['/tmp/shell-output.log'],
      });
      expect(result.notices).toHaveLength(2);
      expect(result.notices[0]).toBe(rawOutput.notices[0]);
      for (const text of [
        result.output,
        result.text,
        result.error!,
        result.notices[1],
      ]) {
        expect(text).toContain(ACP_TOOL_RESULT_TEXT_TRUNCATION_MARKER);
        expect(text).not.toMatch(/[\ud800-\udbff](?![\udc00-\udfff])/u);
        expect(text).not.toMatch(/(?<![\ud800-\udbff])[\udc00-\udfff]/u);
      }
      expect(result.output.startsWith('HEAD-')).toBe(true);
      expect(result.output.endsWith('-TAIL')).toBe(true);
      expect(rawOutput.output).toBe(output);
      expect(rawOutput.truncated).toBe(false);
    },
  );

  it('preserves a small structured shell result unchanged, including empty output', () => {
    const result: ShellResultDisplay = {
      type: 'shell_result',
      version: 1,
      text: 'No output',
      output: '',
      directory: '(root)',
      exitCode: 0,
      signal: null,
      pid: null,
      error: null,
      outcome: 'completed',
      notices: ['Output saved'],
      truncated: true,
      outputFiles: ['/tmp/output.log'],
    };
    const update = toolUpdate([textBlock(result.text)], result);
    expect(projectAcpToolResultUpdate(update)).toBe(update);
  });

  it('redistributes unused field budgets to long shell output', () => {
    const result: ShellResultDisplay = {
      type: 'shell_result',
      version: 1,
      text: 'short',
      output: 'x'.repeat(200_000),
      directory: '/tmp',
      exitCode: 0,
      signal: null,
      pid: null,
      error: null,
      outcome: 'completed',
      notices: ['notice'],
      truncated: false,
      outputFiles: [],
    };
    const projected = asRecord(
      projectAcpToolResultUpdate(toolUpdate([], result)),
    )['rawOutput'] as ShellResultDisplay;
    expect(projected.text).toBe('short');
    expect(projected.notices).toEqual(['notice']);
    expect(projected.truncated).toBe(true);
    expect(jsonBytes(projected)).toBeLessThanOrEqual(
      ACP_TOOL_RESULT_TEXT_JSON_BYTE_BUDGET,
    );
    expect(jsonBytes(projected)).toBeGreaterThan(
      ACP_TOOL_RESULT_TEXT_JSON_BYTE_BUDGET - 8,
    );
  });

  it.each([10, 200_000])(
    'drops unknown structured fields of length %i',
    (size) => {
      const result: ShellResultDisplay = {
        type: 'shell_result',
        version: 1,
        text: 'ok',
        output: 'ok',
        directory: '/tmp',
        exitCode: 0,
        signal: null,
        pid: null,
        error: null,
        outcome: 'completed',
        notices: [],
        truncated: false,
        outputFiles: [],
      };
      const projected = projectAcpToolResultUpdate(
        toolUpdate([], {
          ...result,
          internalPayload: 'x'.repeat(size),
        }),
      );
      expect(asRecord(projected)['rawOutput']).toEqual(result);
      expect(jsonBytes(asRecord(projected)['rawOutput'])).toBeLessThanOrEqual(
        ACP_TOOL_RESULT_TEXT_JSON_BYTE_BUDGET,
      );
    },
  );

  it.each([65_535, 65_536, 65_537])(
    'enforces the rawOutput boundary at %i JSON bytes',
    (targetBytes) => {
      const rawOutput = 'r'.repeat(targetBytes - 2);
      const update = toolUpdate([], rawOutput);
      const projected = projectAcpToolResultUpdate(update);
      const projectedRaw = asRecord(projected)['rawOutput'];

      expect(jsonBytes(projectedRaw)).toBeLessThanOrEqual(
        ACP_TOOL_RESULT_TEXT_JSON_BYTE_BUDGET,
      );
      expect(projected === update).toBe(targetBytes <= 65_536);
    },
  );

  it.each([65_535, 65_536, 65_537])(
    'enforces the content boundary at %i JSON bytes',
    (targetBytes) => {
      const content = [textBlock('c'.repeat(targetBytes - 56))];
      expect(jsonBytes(content)).toBe(targetBytes);
      const update = toolUpdate(content);
      const projected = projectAcpToolResultUpdate(update);

      expect(jsonBytes(asRecord(projected)['content'])).toBeLessThanOrEqual(
        ACP_TOOL_RESULT_TEXT_JSON_BYTE_BUDGET,
      );
      expect(projected === update).toBe(targetBytes <= 65_536);
    },
  );

  it('keeps an approximately 20/80 head and tail preview', () => {
    const source =
      `HEAD-${'h'.repeat(200_000)}` + `-${'t'.repeat(200_000)}-TAIL`;
    const projected = projectAcpToolResultUpdate(toolUpdate([], source));
    const rawOutput = asRecord(projected)['rawOutput'] as string;

    expect(rawOutput).toContain(ACP_TOOL_RESULT_TEXT_TRUNCATION_MARKER);
    expect(rawOutput.startsWith('HEAD-')).toBe(true);
    expect(rawOutput.endsWith('-TAIL')).toBe(true);
    const [head, tail] = rawOutput.split(
      ACP_TOOL_RESULT_TEXT_TRUNCATION_MARKER,
    );
    expect(tail.length).toBeGreaterThan(head.length * 3.9);
    expect(tail.length).toBeLessThan(head.length * 4.1);
  });

  it('never splits valid surrogate pairs at preview boundaries', () => {
    const source = `head-${'😀'.repeat(100_000)}-tail`;
    const projected = projectAcpToolResultUpdate(toolUpdate([], source));
    const rawOutput = asRecord(projected)['rawOutput'] as string;

    expect(rawOutput).not.toMatch(/[\ud800-\udbff](?![\udc00-\udfff])/u);
    expect(rawOutput).not.toMatch(/(?<![\ud800-\udbff])[\udc00-\udfff]/u);
    expect(jsonBytes(rawOutput)).toBeLessThanOrEqual(65_536);
  });

  it('shares a deterministic budget across multiple text blocks', () => {
    const content = [
      textBlock(`first-${'a'.repeat(300_000)}-first-tail`),
      textBlock(`second-${'b'.repeat(300_000)}-second-tail`),
    ];
    const projected = projectAcpToolResultUpdate(toolUpdate(content));
    const texts = contentTexts(projected);

    expect(jsonBytes(asRecord(projected)['content'])).toBeLessThanOrEqual(
      65_536,
    );
    expect(texts).toHaveLength(2);
    expect(texts[0]).toContain(ACP_TOOL_RESULT_TEXT_TRUNCATION_MARKER);
    expect(texts[1]).toContain(ACP_TOOL_RESULT_TEXT_TRUNCATION_MARKER);
    expect(texts[0].startsWith('first-')).toBe(true);
    expect(texts[0].endsWith('-first-tail')).toBe(true);
    expect(texts[1].startsWith('second-')).toBe(true);
    expect(texts[1].endsWith('-second-tail')).toBe(true);
    expect(Math.abs(texts[0].length - texts[1].length)).toBeLessThanOrEqual(1);
  });

  it('keeps small blocks complete while distributing the remaining budget', () => {
    const content = [
      textBlock('small'),
      textBlock('x'.repeat(200_000)),
      textBlock('y'.repeat(200_000)),
    ];
    const projected = projectAcpToolResultUpdate(toolUpdate(content));
    const texts = contentTexts(projected);

    expect(texts[0]).toBe('small');
    expect(texts[1]).toContain(ACP_TOOL_RESULT_TEXT_TRUNCATION_MARKER);
    expect(texts[2]).toContain(ACP_TOOL_RESULT_TEXT_TRUNCATION_MARKER);
    expect(jsonBytes(asRecord(projected)['content'])).toBe(65_536);
  });

  it('saturates the budget after smaller blocks reach their capacity', () => {
    const content = [
      textBlock('a'.repeat(10_000)),
      textBlock('b'.repeat(50_000)),
      textBlock('c'.repeat(200_000)),
    ];
    const projected = projectAcpToolResultUpdate(toolUpdate(content));
    const texts = contentTexts(projected);

    expect(texts[0]).toBe(content[0].content.text);
    expect(texts[1]).toContain(ACP_TOOL_RESULT_TEXT_TRUNCATION_MARKER);
    expect(texts[2]).toContain(ACP_TOOL_RESULT_TEXT_TRUNCATION_MARKER);
    expect(jsonBytes(asRecord(projected)['content'])).toBe(65_536);
  });

  it('bounds pathological many-block content without collapsing it', () => {
    const content = Array.from({ length: 600 }, (_, index) =>
      textBlock(`${index}:${'x'.repeat(40_000)}`),
    );
    const projected = projectAcpToolResultUpdate(toolUpdate(content));
    const texts = contentTexts(projected);

    expect(texts).toHaveLength(content.length);
    expect(
      texts.every((text) =>
        text.includes(ACP_TOOL_RESULT_TEXT_TRUNCATION_MARKER),
      ),
    ).toBe(true);
    expect(jsonBytes(asRecord(projected)['content'])).toBe(65_536);
  });

  it('collapses content when the empty structure cannot fit', () => {
    const content = Array.from({ length: 1_192 }, () => textBlock(''));
    const projected = projectAcpToolResultUpdate(toolUpdate(content));

    expect(contentTexts(projected)).toEqual([
      ACP_TOOL_RESULT_TEXT_TRUNCATION_MARKER,
    ]);
  });

  it('keeps content at exactly the block-count maximum', () => {
    const content = Array.from({ length: 1_191 }, () => textBlock(''));
    const update = toolUpdate(content);

    expect(projectAcpToolResultUpdate(update)).toBe(update);
    expect(contentTexts(update)).toHaveLength(1_191);
  });

  it('collapses content when the minimum marker set cannot fit', () => {
    const content = Array.from({ length: 1_000 }, () =>
      textBlock('x'.repeat(100)),
    );
    const projected = projectAcpToolResultUpdate(toolUpdate(content));

    expect(contentTexts(projected)).toEqual([
      ACP_TOOL_RESULT_TEXT_TRUNCATION_MARKER,
    ]);
  });

  it('reuses the stricter content preview when content and rawOutput match', () => {
    const source = `head-${'x'.repeat(499_999)}-tail`;
    const update = toolUpdate([textBlock(source)], source);
    const projected = projectAcpToolResultUpdate(update);
    const projectedText = contentTexts(projected)[0];

    expect(asRecord(projected)['rawOutput']).toBe(projectedText);
    expect(jsonBytes(asRecord(projected)['content'])).toBeLessThanOrEqual(
      65_536,
    );
    expect(jsonBytes(asRecord(projected)['rawOutput'])).toBeLessThanOrEqual(
      65_536,
    );
  });

  it('projects eligible fields independently', () => {
    const longRaw = 'r'.repeat(100_000);
    const mixedContent = [
      textBlock('text'),
      { type: 'diff', path: 'file.ts', oldText: '', newText: 'new' },
    ];
    const structuredRaw = { value: 'r'.repeat(100_000) };
    const longContent = [textBlock('c'.repeat(100_000))];

    const rawProjected = projectAcpToolResultUpdate(
      toolUpdate(mixedContent, longRaw),
    );
    expect(asRecord(rawProjected)['content']).toBe(mixedContent);
    expect(jsonBytes(asRecord(rawProjected)['rawOutput'])).toBeLessThanOrEqual(
      65_536,
    );

    const contentProjected = projectAcpToolResultUpdate(
      toolUpdate(longContent, structuredRaw),
    );
    const projectedStructuredRaw = asRecord(contentProjected)['rawOutput'];
    expect(projectedStructuredRaw).not.toBe(structuredRaw);
    expect(projectedStructuredRaw).toMatchObject({
      value: expect.stringContaining(ACP_TOOL_RESULT_TEXT_TRUNCATION_MARKER),
    });
    const projectedValue = (projectedStructuredRaw as { value: string }).value;
    expect(projectedValue.startsWith('r')).toBe(true);
    expect(projectedValue.endsWith('r')).toBe(true);
    expect(jsonBytes(projectedStructuredRaw)).toBeLessThanOrEqual(65_536);
    expect(
      jsonBytes(asRecord(contentProjected)['content']),
    ).toBeLessThanOrEqual(65_536);
  });

  it('exempts content blocks with extra fields', () => {
    const content = [
      {
        ...textBlock('x'.repeat(100_000)),
        annotations: { audience: ['assistant'] },
      },
    ];
    const update = toolUpdate(content);

    expect(projectAcpToolResultUpdate(update)).toBe(update);
  });

  it('exempts content blocks whose inner text carries extra fields', () => {
    const content = [
      {
        type: 'content',
        content: {
          type: 'text',
          text: 'x'.repeat(100_000),
          annotations: { audience: ['assistant'] },
        },
      },
    ];
    const update = toolUpdate(content);

    expect(projectAcpToolResultUpdate(update)).toBe(update);
  });

  it.each([
    [
      'diff',
      {
        type: 'diff',
        path: 'file.ts',
        oldText: '',
        newText: 'x'.repeat(100_000),
      },
    ],
    [
      'terminal',
      {
        type: 'terminal',
        terminalId: 'terminal-1',
        output: 'x'.repeat(100_000),
      },
    ],
    [
      'media',
      { type: 'image', data: 'x'.repeat(100_000), mimeType: 'image/png' },
    ],
  ])('exempts oversized %s content', (_name, block) => {
    const content = [block];
    const update = toolUpdate(content);

    expect(projectAcpToolResultUpdate(update)).toBe(update);
    expect(asRecord(update)['content']).toBe(content);
  });

  it('exempts oversized A2UI tool updates as a whole', () => {
    const text = `[${' '.repeat(100_000)}]`;
    const update = toolUpdate([textBlock(text)], text, {
      toolName: 'mcp__ui__present_ui',
      serverId: 'a2ui-ui',
    });

    expect(projectAcpToolResultUpdate(update)).toBe(update);
  });

  it('exempts A2UI updates identified only by serverId', () => {
    const text = `[${' '.repeat(100_000)}]`;
    const update = toolUpdate([textBlock(text)], text, {
      toolName: 'present_quality_report',
      serverId: 'dq-A2UI',
    });

    expect(projectAcpToolResultUpdate(update)).toBe(update);
  });

  it('exempts legacy A2UI updates identified only by toolName', () => {
    const text = `[${' '.repeat(100_000)}]`;
    const update = toolUpdate([textBlock(text)], text, {
      toolName: 'mcp__ui__present_ui',
    });

    expect(projectAcpToolResultUpdate(update)).toBe(update);
  });

  it('is immutable and idempotent', () => {
    const source = 'x'.repeat(100_000);
    const content = [textBlock(source)];
    const update = toolUpdate(content, source);
    const projected = projectAcpToolResultUpdate(update);

    expect(asRecord(update)['content']).toBe(content);
    expect(content[0].content.text).toBe(source);
    expect(projectAcpToolResultUpdate(projected)).toBe(projected);
  });

  it('shares unchanged blocks and metadata when one block is projected', () => {
    const smallBlock = textBlock('small');
    const largeBlock = textBlock('x'.repeat(100_000));
    const meta = { toolName: 'read_file', nested: { stable: true } };
    const update = toolUpdate([smallBlock, largeBlock], undefined, meta);
    const projected = projectAcpToolResultUpdate(update);
    const blocks = asRecord(projected)['content'] as unknown[];

    expect(projected).not.toBe(update);
    expect(blocks[0]).toBe(smallBlock);
    expect(blocks[1]).not.toBe(largeBlock);
    expect(asRecord(projected)['_meta']).toBe(meta);
  });

  it('leaves unrelated and small updates unchanged by reference', () => {
    const small = toolUpdate([textBlock('ok')], 'ok');
    const message = {
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: 'x'.repeat(100_000) },
    } as SessionUpdate;

    expect(projectAcpToolResultUpdate(small)).toBe(small);
    expect(projectAcpToolResultUpdate(message)).toBe(message);
  });

  it('bounds active tool-call updates before completion', () => {
    const update = toolUpdate([], 'x'.repeat(100_000));
    asRecord(update)['status'] = 'in_progress';
    const projected = projectAcpToolResultUpdate(update);

    expect(jsonBytes(asRecord(projected)['rawOutput'])).toBeLessThanOrEqual(
      65_536,
    );
  });

  it.each([
    ['499,999-byte ASCII', 'a'.repeat(499_999)],
    ['500,001-code-unit CJK', '汉'.repeat(500_001)],
  ])('bounds the %s baseline fixture', (_name, source) => {
    const projected = projectAcpToolResultUpdate(
      toolUpdate([textBlock(source)], source),
    );
    expect(jsonBytes(asRecord(projected)['content'])).toBeLessThanOrEqual(
      65_536,
    );
    expect(jsonBytes(asRecord(projected)['rawOutput'])).toBeLessThanOrEqual(
      65_536,
    );
  });

  it('keeps an ordinary projected JSON-RPC frame below 256 KiB', () => {
    const source = 'x'.repeat(499_999);
    const update = projectAcpToolResultUpdate(
      toolUpdate([textBlock(source)], source),
    );
    const frame = {
      jsonrpc: '2.0',
      method: 'session/update',
      params: { sessionId: 'session-1', update },
    };
    const encoded = JSON.stringify(frame);

    expect(() => JSON.parse(encoded)).not.toThrow();
    expect(Buffer.byteLength(encoded, 'utf8')).toBeLessThan(256 * 1024);
  });

  it('bounds an oversized task_execution rawOutput while preserving progress skeleton', () => {
    const sourceCalls = Array.from({ length: 60 }, (_, index) => ({
      callId: `call-${index}`,
      name: index === 59 ? 'edit' : 'read_file',
      status: index === 59 ? 'awaiting_approval' : 'success',
      description: `step-${index}`,
      args: { content: 'a'.repeat(16_384) },
      resultDisplay: 'r'.repeat(16_384),
      responseParts: [{ text: 'p'.repeat(4096) }],
    }));
    const rawOutput = {
      type: 'task_execution',
      subagentName: 'reviewer',
      taskDescription: `DESC-${'d'.repeat(5000)}-DESC-END`,
      taskPrompt: `PROMPT-${'p'.repeat(20_000)}-PROMPT-END`,
      status: 'running',
      result: `RESULT-${'r'.repeat(100_000)}-RESULT-END`,
      tokenCount: 1234,
      executionSummary: { totalToolCalls: 60, outputTokens: 1234 },
      toolCalls: sourceCalls,
    };
    const update = toolUpdate([], rawOutput, { toolName: 'agent' });
    const projected = projectAcpToolResultUpdate(update);
    const projectedRaw = asRecord(projected)['rawOutput'] as Record<
      string,
      unknown
    >;
    const retainedCalls = projectedRaw['toolCalls'] as Array<
      Record<string, unknown>
    >;

    expect(jsonBytes(projectedRaw)).toBeLessThanOrEqual(
      ACP_TOOL_RESULT_TEXT_JSON_BYTE_BUDGET,
    );
    expect(projectedRaw).toMatchObject({
      type: 'task_execution',
      subagentName: 'reviewer',
      status: 'running',
      tokenCount: 1234,
      executionSummary: { totalToolCalls: 60, outputTokens: 1234 },
    });
    expect(retainedCalls.length).toBeGreaterThan(0);
    expect(retainedCalls.length).toBeLessThan(sourceCalls.length);
    expect(projectedRaw['toolCallsOmittedCount']).toBe(
      sourceCalls.length - retainedCalls.length,
    );
    expect(retainedCalls.at(-1)).toMatchObject({
      callId: 'call-59',
      name: 'edit',
      status: 'awaiting_approval',
      description: 'step-59',
    });
    expect(retainedCalls[0]['callId']).not.toBe('call-0');
    for (const call of retainedCalls) {
      expect(call).not.toHaveProperty('responseParts');
      expect(call).not.toHaveProperty('args');
    }
    expect(projectedRaw['taskDescription']).toContain(
      ACP_TOOL_RESULT_TEXT_TRUNCATION_MARKER,
    );
    expect(projectedRaw['result']).toContain(
      ACP_TOOL_RESULT_TEXT_TRUNCATION_MARKER,
    );
    expect(sourceCalls[0]!.responseParts).toHaveLength(1);
    expect(sourceCalls[0]!.args.content).toHaveLength(16_384);
    expect(projectAcpToolResultUpdate(projected)).toBe(projected);
  });

  it('keeps repeated agent progress updates bounded as subagent tool calls accumulate', () => {
    const calls = Array.from({ length: 200 }, (_, index) => ({
      callId: `call-${index}`,
      name: 'read_file',
      status: 'success',
      description: `step-${index}`,
      args: { content: 'x'.repeat(8192) },
      responseParts: [{ text: 'y'.repeat(8192) }],
    }));

    for (const count of [1, 25, 100, 200]) {
      const rawOutput = {
        type: 'task_execution',
        subagentName: 'general-purpose',
        status: 'running',
        toolCalls: calls.slice(0, count),
      };
      const projected = projectAcpToolResultUpdate(
        toolUpdate([], rawOutput, { toolName: 'agent' }),
      );
      const projectedRaw = asRecord(projected)['rawOutput'] as Record<
        string,
        unknown
      >;
      const retainedCalls = projectedRaw['toolCalls'] as Array<
        Record<string, unknown>
      >;
      const frame = {
        jsonrpc: '2.0',
        method: 'session/update',
        params: { sessionId: 'session-1', update: projected },
      };

      expect(jsonBytes(projectedRaw)).toBeLessThanOrEqual(
        ACP_TOOL_RESULT_TEXT_JSON_BYTE_BUDGET,
      );
      expect(Buffer.byteLength(JSON.stringify(frame), 'utf8')).toBeLessThan(
        256 * 1024,
      );
      expect(retainedCalls.at(-1)?.['callId']).toBe(`call-${count - 1}`);
    }
  });

  it('bounds arbitrary oversized object rawOutput and keeps recent list entries', () => {
    const items = Array.from({ length: 1000 }, (_, index) => ({
      id: index,
      value: 'v'.repeat(100),
    }));
    const rawOutput = {
      type: 'custom_result',
      status: 'completed',
      count: 1000,
      items,
    };
    const update = toolUpdate([], rawOutput);
    const projected = projectAcpToolResultUpdate(update);
    const projectedRaw = asRecord(projected)['rawOutput'] as Record<
      string,
      unknown
    >;
    const retainedItems = projectedRaw['items'] as Array<{
      id: number;
      value: string;
    }>;

    expect(jsonBytes(projectedRaw)).toBeLessThanOrEqual(
      ACP_TOOL_RESULT_TEXT_JSON_BYTE_BUDGET,
    );
    expect(projectedRaw).toMatchObject({
      type: 'custom_result',
      status: 'completed',
      count: 1000,
    });
    expect(retainedItems.length).toBeGreaterThan(0);
    expect(retainedItems.length).toBeLessThan(items.length);
    expect(retainedItems.at(-1)?.id).toBe(999);
    expect(rawOutput.items).toHaveLength(1000);
    expect(projectAcpToolResultUpdate(projected)).toBe(projected);

    const longString = {
      type: 'custom_text',
      status: 'running',
      payload: `HEAD-${'z'.repeat(200_000)}-TAIL`,
    };
    const stringProjected = asRecord(
      projectAcpToolResultUpdate(toolUpdate([], longString)),
    )['rawOutput'] as Record<string, unknown>;
    expect(jsonBytes(stringProjected)).toBeLessThanOrEqual(
      ACP_TOOL_RESULT_TEXT_JSON_BYTE_BUDGET,
    );
    expect(stringProjected).toMatchObject({
      type: 'custom_text',
      status: 'running',
    });
    expect(stringProjected['payload']).toContain(
      ACP_TOOL_RESULT_TEXT_TRUNCATION_MARKER,
    );
    expect(stringProjected['payload']).toContain('HEAD-');
    expect(stringProjected['payload']).toContain('-TAIL');
  });

  it.each([65_536, 65_537])(
    'enforces the structured rawOutput boundary at %i JSON bytes',
    (targetBytes) => {
      const overhead = jsonBytes({ payload: '' });
      const rawOutput = {
        payload: 's'.repeat(targetBytes - overhead),
      };
      expect(jsonBytes(rawOutput)).toBe(targetBytes);
      const update = toolUpdate([], rawOutput);
      const projected = projectAcpToolResultUpdate(update);

      expect(jsonBytes(asRecord(projected)['rawOutput'])).toBeLessThanOrEqual(
        ACP_TOOL_RESULT_TEXT_JSON_BYTE_BUDGET,
      );
      expect(projected === update).toBe(targetBytes <= 65_536);
    },
  );

  it('preserves small task_execution and oversized mcp_app structured rawOutput', () => {
    const smallTask = {
      type: 'task_execution',
      subagentName: 'reviewer',
      status: 'running',
      toolCalls: [{ callId: 'call-1', name: 'read_file', status: 'success' }],
    };
    const smallUpdate = toolUpdate([], smallTask, { toolName: 'agent' });
    expect(projectAcpToolResultUpdate(smallUpdate)).toBe(smallUpdate);

    const mcpApp = {
      type: 'mcp_app',
      serverName: 'charts',
      resourceUri: 'ui://charts/chart',
      html: 'h'.repeat(200_000),
      fallbackText: 'chart',
    };
    const mcpUpdate = toolUpdate([], mcpApp);
    expect(projectAcpToolResultUpdate(mcpUpdate)).toBe(mcpUpdate);
  });

  it('accumulates prior toolCallsOmittedCount when re-projecting an oversized task_execution payload', () => {
    const oversizedAgain = {
      type: 'task_execution',
      subagentName: 'reviewer',
      status: 'running',
      toolCallsOmittedCount: 15,
      toolCalls: Array.from({ length: 120 }, (_, i) => ({
        callId: `call-${i}`,
        name: 'read_file',
        status: 'success',
        description: `inspecting file ${i} ${'d'.repeat(400)}`,
        resultDisplay: `result ${i} ${'r'.repeat(800)}`,
      })),
    };
    const projected = asRecord(
      projectAcpToolResultUpdate(
        toolUpdate([], oversizedAgain, { toolName: 'agent' }),
      ),
    )['rawOutput'] as Record<string, unknown>;
    expect(jsonBytes(projected)).toBeLessThanOrEqual(
      ACP_TOOL_RESULT_TEXT_JSON_BYTE_BUDGET,
    );
    const retained = (projected['toolCalls'] as unknown[]).length;
    expect(retained).toBeLessThan(120);
    expect(projected['toolCallsOmittedCount']).toBe(15 + (120 - retained));
  });
});
