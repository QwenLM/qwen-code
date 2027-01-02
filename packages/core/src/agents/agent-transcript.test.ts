/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import {
  getSubagentSessionDir,
  getAgentJsonlPath,
  getAgentMetaPath,
  getAgentMetaTerminalSummary,
  attachJsonlTranscriptWriter,
  buildAgentTranscriptAttach,
  normalizeResumedAgentDepth,
  readAgentMeta,
  readAgentTrace,
  readLastTranscriptRecordUuidSync,
  writeAgentMeta,
  type AgentMeta,
  type AttachJsonlOptions,
} from './agent-transcript.js';
import {
  AgentEventEmitter,
  AgentEventType,
  type AgentRoundTextEvent,
  type AgentToolCallEvent,
  type AgentToolResponsesFinalizedEvent as Finalized,
} from './runtime/agent-events.js';
import type { ChatRecord } from '../services/chatRecordingService.js';
import type { Config } from '../config/config.js';
import {
  fnResponse,
  modelText,
  userText,
} from '../test-utils/model-fixtures.js';

// Pin the git-branch annotation without spawning git: buildAgentTranscriptAttach
// is the only consumer of getCachedGitBranch in this file's import graph.
// vi.hoisted so the attach tests can also pin WHICH directory the builder
// hands to the lookup (project root, not the storage dir).
const { getCachedGitBranchMock } = vi.hoisted(() => ({
  getCachedGitBranchMock: vi.fn(() => 'test-branch'),
}));

vi.mock('../utils/gitUtils.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../utils/gitUtils.js')>();
  return {
    ...actual,
    getCachedGitBranch: getCachedGitBranchMock,
  };
});

describe('agent-transcript', () => {
  describe('path helpers', () => {
    it('places the session dir under projectDir/subagents/<sessionId>', () => {
      expect(getSubagentSessionDir('/proj', 'sess-1')).toBe(
        path.join('/proj', 'subagents', 'sess-1'),
      );
    });

    it('returns .jsonl path for the canonical transcript', () => {
      expect(getAgentJsonlPath('/proj', 'sess-1', 'agent-1')).toBe(
        path.join('/proj', 'subagents', 'sess-1', 'agent-agent-1.jsonl'),
      );
    });

    it('returns .meta.json path for the sidecar', () => {
      expect(getAgentMetaPath('/proj', 'sess-1', 'agent-1')).toBe(
        path.join('/proj', 'subagents', 'sess-1', 'agent-agent-1.meta.json'),
      );
    });

    it('sanitizes agentId to prevent path traversal', () => {
      const result = getAgentJsonlPath(
        '/proj',
        'sess-1',
        '../../../etc/passwd',
      );
      expect(result).not.toContain('..');
      expect(result).toContain(
        path.join('/proj', 'subagents', 'sess-1') + path.sep,
      );
      expect(result.endsWith('.jsonl')).toBe(true);
    });

    it('sanitizes sessionId to prevent path traversal', () => {
      const result = getAgentJsonlPath('/proj', '../escape', 'agent-1');
      expect(result).not.toContain('..');
      expect(
        result.startsWith(path.join('/proj', 'subagents') + path.sep),
      ).toBe(true);
    });

    it('preserves alphanumerics, underscores, and hyphens in agentId', () => {
      expect(getAgentJsonlPath('/proj', 'sess', 'agent_1-abc')).toBe(
        path.join('/proj', 'subagents', 'sess', 'agent-agent_1-abc.jsonl'),
      );
    });
  });

  describe('buildAgentTranscriptAttach', () => {
    beforeEach(() => {
      getCachedGitBranchMock.mockClear();
    });

    function makeConfig(cliVersion: string): Config {
      return {
        getSessionId: () => 'sess-9',
        getProjectRoot: () => '/proj/root',
        getCliVersion: () => cliVersion,
        storage: { getProjectDir: () => '/proj/dir' },
      } as unknown as Config;
    }

    it('assembles the path and launch metadata every attach site shares', () => {
      const { jsonlPath, options } = buildAgentTranscriptAttach(
        makeConfig('1.2.3'),
        'agent-1',
      );

      expect(jsonlPath).toBe(
        getAgentJsonlPath('/proj/dir', 'sess-9', 'agent-1'),
      );
      expect(options).toEqual({
        agentId: 'agent-1',
        sessionId: 'sess-9',
        cwd: '/proj/root',
        version: '1.2.3',
        gitBranch: 'test-branch',
      });
      // The branch lookup is anchored at the project root — the storage dir
      // is never inside a git repo, so a swap would silently drop gitBranch
      // from every transcript.
      expect(getCachedGitBranchMock).toHaveBeenCalledWith('/proj/root');
    });

    it('falls back to an unknown version when the CLI reports none', () => {
      const { options } = buildAgentTranscriptAttach(makeConfig(''), 'agent-1');
      expect(options.version).toBe('unknown');
    });

    it('routes the path through an overridden sessionId for resume', () => {
      const { jsonlPath, options } = buildAgentTranscriptAttach(
        makeConfig('1.2.3'),
        'agent-1',
        { sessionId: 'launch-session' },
      );

      expect(options.sessionId).toBe('launch-session');
      expect(jsonlPath).toBe(
        getAgentJsonlPath('/proj/dir', 'launch-session', 'agent-1'),
      );
    });
  });

  describe('writeAgentMeta', () => {
    let tempDir: string;
    let metaPath: string;

    beforeEach(() => {
      tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'meta-test-'));
      metaPath = path.join(tempDir, 'subagents', 's1', 'agent-a.meta.json');
    });

    afterEach(() => {
      fs.rmSync(tempDir, { recursive: true, force: true });
    });

    const minimalMeta = (): AgentMeta => ({
      agentId: 'a',
      agentType: 'x',
      description: 'd',
      parentSessionId: 's',
      parentAgentId: null,
      createdAt: 'now',
    });

    it('writes a JSON sidecar with the expected fields', () => {
      const meta: AgentMeta = {
        agentId: 'a',
        agentType: 'explore',
        description: 'Explore: list ts files',
        parentSessionId: 's1',
        parentAgentId: null,
        createdAt: '2026-04-20T00:00:00.000Z',
      };
      writeAgentMeta(metaPath, meta);
      const parsed = JSON.parse(fs.readFileSync(metaPath, 'utf-8'));
      expect(parsed).toEqual(meta);
    });

    it('creates parent directories that do not yet exist', () => {
      const nested = path.join(
        tempDir,
        'a',
        'deeply',
        'nested',
        'agent.meta.json',
      );
      writeAgentMeta(nested, minimalMeta());
      expect(fs.existsSync(nested)).toBe(true);
    });

    it('reads back a previously-written meta sidecar', () => {
      writeAgentMeta(metaPath, {
        ...minimalMeta(),
        status: 'running',
        subagentName: 'explore',
        resolvedApprovalMode: 'auto-edit',
        executionAllowedTools: [],
      });

      expect(readAgentMeta(metaPath)).toMatchObject({
        agentId: 'a',
        status: 'running',
        subagentName: 'explore',
        executionAllowedTools: [],
      });
    });

    it('caps persisted terminal activity and omits pending timeout notices', () => {
      const activities = Array.from({ length: 12 }, (_, index) => ({
        name: `tool-${index}`,
        description: `activity-${index}`,
        at: index,
      }));
      const summary = getAgentMetaTerminalSummary(
        { totalTokens: 12, outputTokens: 8, toolUses: 12, durationMs: 100 },
        [
          ...activities,
          {
            name: 'write_file',
            description: 'Waiting for tool settlement',
            at: 12,
            pendingToolCallId: 'call-1',
          },
        ],
      );

      expect(summary.stats).toEqual({
        totalTokens: 12,
        outputTokens: 8,
        toolUses: 12,
        durationMs: 100,
      });
      expect(summary.recentActivities).toHaveLength(10);
      expect(summary.recentActivities?.[0]?.name).toBe('tool-2');
      expect(summary.recentActivities?.at(-1)?.name).toBe('tool-11');
    });
  });

  describe('attachJsonlTranscriptWriter (canonical)', () => {
    let tempDir: string;
    let jsonlPath: string;

    beforeEach(() => {
      tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jsonl-test-'));
      jsonlPath = path.join(tempDir, 's', 'agent-x.jsonl');
    });

    afterEach(() => {
      vi.restoreAllMocks();
      fs.rmSync(tempDir, { recursive: true, force: true });
    });

    const exists = (suffix = '') => fs.existsSync(jsonlPath + suffix);
    const lines = (suffix: string) =>
      fs
        .readFileSync(jsonlPath + suffix, 'utf8')
        .split('\n')
        .filter((l) => l.trim().length > 0)
        .map((l) => JSON.parse(l));
    const readJsonl = (): ChatRecord[] => lines('');
    const kinds = (records: ChatRecord[]) =>
      records.map((record) => [record.type, record.subtype]);

    type Emit = (emitter: AgentEventEmitter) => void;
    const ev = { subagentId: 'agent-x', round: 1 };
    const roundText =
      (text: string, more: Partial<AgentRoundTextEvent> = {}): Emit =>
      (e) =>
        e.emit(AgentEventType.ROUND_TEXT, {
          ...ev,
          text,
          thoughtText: '',
          timestamp: Date.now(),
          ...more,
        });
    const streamText =
      (text: string, thought: boolean, timestamp: number): Emit =>
      (e) =>
        e.emit(AgentEventType.STREAM_TEXT, { ...ev, text, thought, timestamp });
    const toolCall =
      (
        callId: string,
        name: string,
        args: Record<string, unknown>,
        description: string,
        more: Partial<AgentToolCallEvent> = {},
      ): Emit =>
      (e) =>
        e.emit(AgentEventType.TOOL_CALL, {
          ...ev,
          callId,
          name,
          args,
          description,
          timestamp: Date.now(),
          ...more,
        });
    // One finalized response whose single functionResponse part answers callId.
    const finalized =
      (
        callId: string,
        name: string,
        response: Record<string, unknown>,
        extra: Pick<Finalized['responses'][number], 'durationMs'> = {},
        timestamp = Date.now(),
      ): Emit =>
      (e) =>
        e.emit(AgentEventType.TOOL_RESPONSES_FINALIZED, {
          ...ev,
          responses: [
            {
              callId,
              ...extra,
              responseParts: [fnResponse(name, response, callId)],
            },
          ],
          timestamp,
        });
    // `kind` omitted means the key is absent (legacy events).
    const external =
      (
        text: string,
        kind?: 'message' | 'notification',
        timestamp = 100,
      ): Emit =>
      (e) =>
        e.emit(AgentEventType.EXTERNAL_MESSAGE, {
          subagentId: 'agent-x',
          ...(kind ? { kind } : {}),
          text,
          timestamp,
        });
    const usage = () => ({
      promptTokenCount: 100,
      candidatesTokenCount: 20,
      cachedContentTokenCount: 40,
      totalTokenCount: 120,
    });

    // Required attach options only; `named` adds the display fields.
    const bare = {
      agentId: 'agent-x',
      sessionId: 'session-1',
      cwd: '/proj',
      version: '1.2.3',
    };
    const named = { ...bare, agentName: 'explore', agentColor: 'blue' };

    /** Attaches a writer (`opts` + `extra`) and runs `events` through it. */
    function start(
      events: Emit[] = [],
      extra: Partial<AttachJsonlOptions> = {},
      opts: AttachJsonlOptions = { ...named, gitBranch: 'main' },
    ) {
      const emitter = new AgentEventEmitter();
      const { cleanup } = attachJsonlTranscriptWriter(emitter, jsonlPath, {
        ...opts,
        ...extra,
      });
      events.forEach((emit) => emit(emitter));
      return { emitter, cleanup };
    }

    /** start() + cleanup(); returns the records on disk ([] when no file). */
    function write(...args: Parameters<typeof start>): ChatRecord[] {
      start(...args).cleanup();
      return exists() ? readJsonl() : [];
    }

    it('persists lifecycle transitions once without adding model messages', () => {
      const base = {
        v: 1 as const,
        kind: 'tool' as const,
        sessionId: 'session-1',
        executionId: 'exec-1',
        callId: 'call-1',
        toolName: 'read',
        subagentId: 'agent-x',
      };
      const begun = {
        ...base,
        phase: 'started' as const,
        executionStatus: 'running' as const,
        startedAt: 100,
      };
      const ended = {
        ...base,
        phase: 'ended' as const,
        executionStatus: 'success' as const,
        outcome: 'success' as const,
        startedAt: 100,
        endedAt: 120,
        executionDurationMs: 20,
      };
      const records = write([
        (e) => {
          for (let i = 0; i < 2; i++)
            e.emit(AgentEventType.TOOL_OUTPUT_UPDATE, {
              ...ev,
              callId: 'call-1',
              outputChunk: '',
              lifecycle: begun,
              timestamp: 100,
            });
        },
        (e) =>
          e.emit(AgentEventType.TOOL_RESULT, {
            ...ev,
            callId: 'call-1',
            name: 'read',
            success: true,
            lifecycle: ended,
            timestamp: 120,
          }),
        (e) =>
          e.emit(AgentEventType.TOOL_OUTPUT_UPDATE, {
            ...ev,
            callId: 'call-1',
            outputChunk: '',
            lifecycle: ended,
            timestamp: 120,
          }),
      ]);
      expect(records).toHaveLength(2);
      expect(
        records.every(
          (r) =>
            r.type === 'system' && r.subtype === 'ui_telemetry' && !r.message,
        ),
      ).toBe(true);
      expect(records[1].systemPayload).toEqual({
        uiEvent: { ...ended, 'event.name': 'tool_lifecycle' },
      });
    });

    it.each([false, true])(
      'drains late lifecycle after cleanup or releases at deadline (%s)',
      (expire) => {
        vi.useFakeTimers();
        try {
          const { emitter, cleanup } = start();
          const base = {
            v: 1 as const,
            kind: 'tool' as const,
            sessionId: 'session-1',
            executionId: 'late',
            callId: 'call',
            toolName: 'read',
          };
          emitter.emit(AgentEventType.TOOL_OUTPUT_UPDATE, {
            ...ev,
            callId: 'call',
            outputChunk: '',
            lifecycle: {
              ...base,
              phase: 'started',
              executionStatus: 'running',
              startedAt: 100,
            },
            timestamp: 100,
          });
          cleanup();
          expect(
            emitter.rawListeners(AgentEventType.TOOL_OUTPUT_UPDATE),
          ).toHaveLength(1);
          if (expire) vi.advanceTimersByTime(30_000);
          emitter.emit(AgentEventType.TOOL_OUTPUT_UPDATE, {
            ...ev,
            callId: 'call',
            outputChunk: '',
            lifecycle: {
              ...base,
              phase: 'ended',
              executionStatus: 'cancelled',
              outcome: 'cancelled',
              startedAt: 100,
              endedAt: 120,
              executionDurationMs: 20,
            },
            timestamp: 120,
          });
          expect(readJsonl()).toHaveLength(expire ? 1 : 2);
          expect(
            emitter.rawListeners(AgentEventType.TOOL_OUTPUT_UPDATE),
          ).toHaveLength(0);
          expect(emitter.rawListeners(AgentEventType.TOOL_RESULT)).toHaveLength(
            0,
          );
        } finally {
          vi.useRealTimers();
        }
      },
    );

    it('stamps base fields on every subagent record', () => {
      const records = write([roundText('Hello')]);
      expect(records).toHaveLength(1);
      const r = records[0];
      expect(r.agentId).toBe('agent-x');
      expect(r.agentName).toBe('explore');
      expect(r.agentColor).toBe('blue');
      expect(r.isSidechain).toBe(true);
      expect(r.sessionId).toBe('session-1');
      expect(r.cwd).toBe('/proj');
      expect(r.version).toBe('1.2.3');
      expect(r.gitBranch).toBe('main');
      expect(r.parentUuid).toBeNull();
    });

    it('records fork bootstrap and launch prompt as system records before runtime events', () => {
      const records = write([roundText('started')], {
        bootstrapHistory: [
          userText('bootstrap env'),
          modelText('bootstrap ack'),
        ],
        initialUserPrompt: 'visible launch prompt',
        launchTaskPrompt: 'Begin.',
      });
      expect(kinds(records)).toEqual([
        ['system', 'agent_bootstrap'],
        ['user', undefined],
        ['system', 'agent_launch_prompt'],
        ['assistant', undefined],
      ]);
      expect(records[0]?.systemPayload).toMatchObject({
        kind: 'fork',
        history: [userText('bootstrap env'), modelText('bootstrap ack')],
      });
      expect(records[2]?.systemPayload).toMatchObject({
        displayText: 'Begin.',
      });
    });

    it('writes bootstrap records even when inherited history is empty', () => {
      const records = write([], {
        bootstrapHistory: [],
        launchTaskPrompt: 'Begin.',
      });
      expect(kinds(records)).toEqual([
        ['system', 'agent_bootstrap'],
        ['system', 'agent_launch_prompt'],
      ]);
      expect(records[0]?.systemPayload).toMatchObject({
        kind: 'fork',
        history: [],
      });
      expect(records[0]?.systemPayload).not.toHaveProperty(
        'executionAllowedTools',
      );
    });

    it('seeds an agent_retry system marker at the retry seam', () => {
      write([roundText('attempt one')], { initialUserPrompt: 'task' });
      const records = write(
        [roundText('attempt two')],
        { appendToExisting: true, retryAttempt: 2 },
        bare,
      );
      expect(kinds(records)).toEqual([
        ['user', undefined],
        ['assistant', undefined],
        ['system', 'agent_retry'],
        ['assistant', undefined],
      ]);
      expect(records[2]?.systemPayload).toEqual({ attempt: 2 });
      expect(records[2]?.parentUuid).toBe(records[1]?.uuid);
      expect(records[3]?.parentUuid).toBe(records[2]?.uuid);
    });

    it('writes a ROUND_TEXT event as an assistant record with text part', () => {
      const records = write([roundText('Hello', { usageMetadata: usage() })]);
      expect(records).toHaveLength(1);
      expect(records[0].type).toBe('assistant');
      expect(records[0].message?.parts?.[0]).toMatchObject({ text: 'Hello' });
      expect(records[0].usageMetadata).toMatchObject({
        promptTokenCount: 100,
        candidatesTokenCount: 20,
        cachedContentTokenCount: 40,
      });
    });

    it('persists thought content and live stream chunks separately', () => {
      const { cleanup } = start([
        streamText('thinking now', true, 1),
        streamText('x'.repeat(64 * 1024), false, 1),
        roundText('answer', { thoughtText: 'thinking now', timestamp: 2 }),
      ]);
      expect(readJsonl()[0].message?.parts).toEqual([
        { text: 'thinking now', thought: true },
        { text: 'answer' },
      ]);
      expect(lines('.stream')[0]).toMatchObject({
        runId: readJsonl()[0].agentRunId,
        round: 1,
        text: 'thinking now',
        thought: true,
        timestamp: 1,
      });
      expect(readJsonl()[0].agentRound).toBe(1);
      cleanup();
      expect(exists('.stream')).toBe(false);
    });

    it('flushes live stream chunks when the pending buffer reaches 64 KiB', () => {
      const { emitter, cleanup } = start([
        streamText('x'.repeat(32 * 1024), false, 1),
      ]);
      expect(exists('.stream')).toBe(false);
      streamText('y'.repeat(32 * 1024), false, 2)(emitter);

      expect(exists('.stream')).toBe(true);
      const records = lines('.stream');
      expect(records).toHaveLength(2);
      expect(records[1]).toMatchObject({
        round: 1,
        thought: false,
        timestamp: 2,
      });
      cleanup();
      expect(exists('.stream')).toBe(false);
    });

    it('replaces a stale stream sidecar when a writer starts', () => {
      fs.mkdirSync(path.dirname(jsonlPath), { recursive: true });
      fs.writeFileSync(`${jsonlPath}.stream`, 'stale\n');

      const { cleanup } = start();

      expect(exists('.stream')).toBe(false);
      cleanup();
    });

    it('writes usage-only ROUND_TEXT with a model message for exporters', () => {
      const records = write([
        roundText('', { runId: 'run-1', usageMetadata: usage() }),
      ]);
      expect(records).toHaveLength(1);
      expect(records[0]).toMatchObject({
        type: 'assistant',
        message: { role: 'model', parts: [] },
        usageMetadata: usage(),
        agentRunId: 'run-1',
        agentRound: 1,
      });
    });

    it('drops ROUND_TEXT with no text, thought, or usage', () => {
      write([roundText('')]);
      expect(exists()).toBe(false);
    });

    it('writes TOOL_CALL events as assistant records with functionCall parts', () => {
      const records = write([
        toolCall('c1', 'read_file', { file_path: '/x.txt' }, 'read x'),
      ]);
      expect(records).toHaveLength(1);
      expect(records[0].message?.parts?.[0]?.functionCall).toMatchObject({
        id: 'c1',
        name: 'read_file',
        args: { file_path: '/x.txt' },
      });
    });

    it('persists the model-facing identity for bridged tool calls', () => {
      const bridged = {
        name: 'mcp__docs__read',
        arguments: { path: 'README.md' },
      };
      const [record] = write([
        toolCall('c1', 'mcp__docs__read', { path: 'README.md' }, 'read docs', {
          modelFacingName: 'tool_call',
          modelFacingArgs: bridged,
        }),
      ]);
      expect(record?.message?.parts?.[0]?.functionCall).toEqual({
        id: 'c1',
        name: 'tool_call',
        args: { name: 'mcp__docs__read', arguments: { path: 'README.md' } },
      });
    });

    it('persists only nested session readiness transitions and removes the listener', () => {
      const { emitter, cleanup } = start([
        toolCall('nested', 'agent', {}, 'nested'),
      ]);
      const update = (ready: boolean) =>
        emitter.emit(AgentEventType.TOOL_OUTPUT_UPDATE, {
          ...ev,
          callId: 'nested',
          outputChunk: {
            type: 'task_execution',
            subagentName: 'general-purpose',
            taskDescription: 'nested',
            taskPrompt: 'nested',
            status: 'running',
            subagentSessionReady: ready,
          },
          timestamp: Date.now(),
        });
      update(false);
      update(true);
      update(true);
      cleanup();
      update(false);
      const records = readJsonl();
      expect(records.map((record) => record.type)).toEqual([
        'assistant',
        'system',
        'system',
      ]);
      expect(
        records.slice(1).map((record) => ({
          subtype: record.subtype,
          payload: record.systemPayload,
        })),
      ).toEqual(
        [false, true].map((subagentSessionReady) => ({
          subtype: 'agent_session_ready',
          payload: { callId: 'nested', subagentSessionReady },
        })),
      );
      expect(records[1].parentUuid).toBe(records[0].uuid);
      expect(records[2].parentUuid).toBe(records[1].uuid);
    });

    it('preserves a nested launch failure in its finalized result', () => {
      const records = write([
        toolCall('nested', 'agent', {}, 'nested'),
        finalized('nested', 'agent', { error: 'Registration failed' }),
      ]);
      expect(records[1].systemPayload).toEqual({
        callId: 'nested',
        subagentSessionReady: false,
      });
      expect(records[2].toolCallResult).toEqual({
        callId: 'nested',
        status: 'error',
      });
    });

    it('does not persist provisional TOOL_RESULT response parts', () => {
      write([
        (e) =>
          e.emit(AgentEventType.TOOL_RESULT, {
            ...ev,
            callId: 'c1',
            name: 'read_file',
            success: true,
            responseParts: [
              fnResponse('read_file', { output: 'unfinalized' }, 'c1'),
            ],
            timestamp: Date.now(),
          }),
      ]);
      expect(exists()).toBe(false);
    });

    it('writes finalized tool responses with toolCallResult metadata', () => {
      const records = write([
        finalized('c1', 'read_file', { output: 'done' }, { durationMs: 7 }),
      ]);
      expect(records).toHaveLength(1);
      expect(records[0].type).toBe('tool_result');
      expect(records[0].toolCallResult).toMatchObject({
        callId: 'c1',
        durationMs: 7,
      });
    });

    it('marks a finalized tool response with success:false as an error', () => {
      const records = write([
        (e) =>
          e.emit(AgentEventType.TOOL_RESPONSES_FINALIZED, {
            ...ev,
            responses: [
              {
                callId: 'c1',
                success: false,
                responseParts: [fnResponse('read_file', { output: 'x' }, 'c1')],
              },
            ],
            timestamp: Date.now(),
          }),
      ]);
      expect(records[0].toolCallResult).toMatchObject({
        callId: 'c1',
        status: 'error',
      });
    });

    it('preserves finalized responseParts', () => {
      const records = write([
        finalized('c1', 'read_file', { output: 'line1\nline2\n' }),
      ]);
      expect(records[0].message?.parts).toEqual([
        fnResponse('read_file', { output: 'line1\nline2\n' }, 'c1'),
      ]);
    });

    it('chains parentUuid across multiple records', () => {
      const records = write([
        roundText('hi', { timestamp: 1 }),
        toolCall('c1', 'read_file', {}, '', { timestamp: 2 }),
        finalized('c1', 'read_file', { output: 'done' }, {}, 3),
      ]);
      expect(records).toHaveLength(3);
      expect(records[0].parentUuid).toBeNull();
      expect(records[1].parentUuid).toBe(records[0].uuid);
      expect(records[2].parentUuid).toBe(records[1].uuid);
    });

    it('seeds the JSONL with the launching prompt as a user-role record', () => {
      const records = write([], {
        initialUserPrompt: 'Find all TODO comments',
      });
      expect(records).toHaveLength(1);
      expect(records[0].type).toBe('user');
      expect(records[0].message).toEqual(userText('Find all TODO comments'));
      expect(records[0].isSidechain).toBe(true);
      expect(records[0].parentUuid).toBeNull();
    });

    it('skips an empty initialUserPrompt so the chain stays clean', () => {
      write([], { initialUserPrompt: '' });
      expect(exists()).toBe(false);
    });

    it('writes EXTERNAL_MESSAGE events as user records chained after the seed', () => {
      const records = write([external('follow-up from parent', 'message')], {
        initialUserPrompt: 'initial prompt',
      });
      expect(records).toHaveLength(2);
      expect(records[1].type).toBe('user');
      expect(records[1].message).toEqual(userText('follow-up from parent'));
      expect(records[1].externalInputKind).toBe('message');
      expect(records[1].parentUuid).toBe(records[0].uuid);
    });

    it('preserves notification kind for EXTERNAL_MESSAGE records', () => {
      const records = write([
        external('<task-notification />', 'notification'),
      ]);
      expect(records).toHaveLength(1);
      expect(records[0].type).toBe('user');
      expect(records[0].message).toEqual(userText('<task-notification />'));
      expect(records[0].externalInputKind).toBe('notification');
    });

    it('defaults legacy EXTERNAL_MESSAGE events without kind to message records', () => {
      const records = write([external('legacy follow-up from parent')]);
      expect(records).toHaveLength(1);
      expect(records[0].type).toBe('user');
      expect(records[0].message).toEqual(
        userText('legacy follow-up from parent'),
      );
      expect(records[0].externalInputKind).toBe('message');
    });

    it('stops writing after cleanup', () => {
      const { emitter, cleanup } = start();
      cleanup();
      roundText('late', { timestamp: 1 })(emitter);
      external('late injection', 'notification', 2)(emitter);
      expect(exists()).toBe(false);
    });

    it('appends when path lstat reports dev 0 (Windows shape)', () => {
      // Windows path-based lstat reports dev 0 while fstat on the handle
      // reports the volume serial (#21828). The transcript identity
      // re-checks must use the shared dev-0-tolerant predicate, or the
      // append refuses even though the no-follow open succeeded.
      fs.mkdirSync(path.dirname(jsonlPath), { recursive: true });
      fs.writeFileSync(jsonlPath, 'original\n', { mode: 0o644 });

      const realLstatSync = fs.lstatSync.bind(fs);
      vi.spyOn(fs, 'lstatSync').mockImplementation((target, opts) => {
        const stats = realLstatSync(target, opts as { bigint: true });
        if (
          String(target) === jsonlPath &&
          opts &&
          (opts as { bigint?: boolean }).bigint
        ) {
          return Object.assign(
            Object.create(Object.getPrototypeOf(stats)),
            stats,
            { dev: 0n },
          );
        }
        return stats;
      });

      const emitter = new AgentEventEmitter();
      const { cleanup } = attachJsonlTranscriptWriter(emitter, jsonlPath, {
        ...bare,
        appendToExisting: true,
        initialUserPrompt: 'windows-dev-zero',
      });
      cleanup();

      expect(fs.readFileSync(jsonlPath, 'utf8')).toContain('windows-dev-zero');
    });

    it('removes a just-created transcript when cleanup lstat reports dev 0', () => {
      // The post-create identity check fails (path names a different
      // inode), so the writer must remove the entry it just created. On
      // Windows the cleanup lstat reports dev 0 while the created handle
      // reports the volume serial; the cleanup guard must use the shared
      // dev-0-tolerant predicate or the zero-byte entry is left behind.
      const realLstatSync = fs.lstatSync.bind(fs);
      let successful = 0;
      // Windows createExclusive verifies identity inside the open helper
      // before the transcript re-check, adding one lstat to the sequence.
      const failAt = process.platform === 'win32' ? 2 : 1;
      vi.spyOn(fs, 'lstatSync').mockImplementation((target, opts) => {
        const stats = realLstatSync(target, opts as { bigint: true });
        if (
          String(target) === jsonlPath &&
          opts &&
          (opts as { bigint?: boolean }).bigint
        ) {
          successful += 1;
          if (successful === failAt) {
            return Object.assign(
              Object.create(Object.getPrototypeOf(stats)),
              stats,
              { ino: stats.ino + 1n },
            );
          }
          if (successful === failAt + 1) {
            return Object.assign(
              Object.create(Object.getPrototypeOf(stats)),
              stats,
              { dev: 0n },
            );
          }
        }
        return stats;
      });

      const emitter = new AgentEventEmitter();
      const { cleanup } = attachJsonlTranscriptWriter(emitter, jsonlPath, {
        ...bare,
        initialUserPrompt: 'cleanup-dev-zero',
      });
      cleanup();

      expect(fs.existsSync(jsonlPath)).toBe(false);
    });

    it('appends onto an existing transcript when appendToExisting is enabled', () => {
      write([], { initialUserPrompt: 'initial prompt' });
      const records = write(
        [],
        { appendToExisting: true, initialUserPrompt: 'resume prompt' },
        named,
      );
      expect(records).toHaveLength(2);
      expect(records[1].parentUuid).toBe(records[0].uuid);
      expect(readLastTranscriptRecordUuidSync(jsonlPath)).toBe(records[1].uuid);
    });
  });

  describe('normalizeResumedAgentDepth', () => {
    it('passes through valid persisted depths and absent values', () => {
      expect(normalizeResumedAgentDepth(undefined)).toBeUndefined();
      expect(normalizeResumedAgentDepth(0)).toBe(0);
      expect(normalizeResumedAgentDepth(3)).toBe(3);
      expect(normalizeResumedAgentDepth(100)).toBe(100);
    });

    it('fails closed (no spawn capacity) on tampered or corrupt values', () => {
      // A negative depth would make canSpawnNestedAgent() pass for every
      // cap; clamping down to 0 would likewise fail open by granting full
      // spawn capacity. Anything invalid pins to the ceiling instead.
      expect(normalizeResumedAgentDepth(-50)).toBe(100);
      // JSON `-1e309` parses to -Infinity.
      expect(normalizeResumedAgentDepth(-Infinity)).toBe(100);
      expect(normalizeResumedAgentDepth(Infinity)).toBe(100);
      expect(normalizeResumedAgentDepth(NaN)).toBe(100);
      expect(normalizeResumedAgentDepth(2.5)).toBe(100);
      expect(normalizeResumedAgentDepth(101)).toBe(100);
      expect(normalizeResumedAgentDepth(null as unknown as number)).toBe(
        undefined,
      );
    });
  });

  describe('readAgentTrace', () => {
    let projectDir: string;

    beforeEach(() => {
      projectDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-trace-'));
    });

    afterEach(() => {
      fs.rmSync(projectDir, { recursive: true, force: true });
    });

    it('returns complete, filtered lineage and marks missing parents', async () => {
      const sessionId = 'session-1';
      // [agentId, agentType, description, parentAgentId, status?]; createdAt
      // ticks one second per row, and rows without a status omit the key.
      const rows: Array<
        [string, string, string, string | null, AgentMeta['status']?]
      > = [
        ['root', 'reviewer', 'root task', null, 'completed'],
        ['child', 'tester', 'child task', 'root', 'running'],
        ['orphan', 'tester', 'orphan task', 'missing'],
        ['cycle-a', 'tester', 'cycle a', 'cycle-b'],
        ['cycle-b', 'tester', 'cycle b', 'cycle-a'],
        ['0-cycle-child', 'tester', 'cycle child', 'cycle-a'],
      ];
      rows.forEach(
        ([agentId, agentType, description, parentAgentId, status], i) =>
          writeAgentMeta(getAgentMetaPath(projectDir, sessionId, agentId), {
            agentId,
            agentType,
            description,
            parentSessionId: sessionId,
            parentAgentId,
            createdAt: `2026-01-01T00:00:0${i}.000Z`,
            ...(status ? { status } : {}),
          }),
      );

      const trace = await readAgentTrace(projectDir, sessionId, 'root');

      expect(trace.rootAgentIds).toEqual(['root']);
      expect(trace.nodes.map((node) => node.agentId)).toEqual([
        'root',
        'child',
      ]);
      expect(
        trace.nodes.find((node) => node.agentId === 'child'),
      ).toMatchObject({ rootAgentId: 'root', lineageState: 'complete' });
      const fullTrace = await readAgentTrace(projectDir, sessionId);
      expect(
        fullTrace.nodes.find((node) => node.agentId === 'orphan'),
      ).toMatchObject({ lineageState: 'orphaned' });
      expect(
        fullTrace.nodes
          .filter((node) => node.lineageState === 'cycle')
          .map((node) => node.rootAgentId),
      ).toEqual(['cycle-a', 'cycle-a', 'cycle-a']);
    });
  });

  describe.skipIf(process.platform === 'win32')(
    'transcript permission and path hardening (POSIX)',
    () => {
      let tempDir: string;
      let jsonlPath: string;
      let streamPath: string;
      let metaPath: string;
      let originalUmask: number;

      const makeOptions = (
        overrides: Partial<AttachJsonlOptions> = {},
      ): AttachJsonlOptions => ({
        agentId: 'agent-sec',
        sessionId: 'sess-sec',
        cwd: '/repo',
        version: '1.0.0',
        ...overrides,
      });

      const sampleMeta = (): AgentMeta => ({
        agentId: 'agent-sec',
        agentType: 'explore',
        description: 'security test',
        parentSessionId: 'sess-sec',
        parentAgentId: null,
        createdAt: '2026-12-01T00:00:00.000Z',
      });

      beforeEach(() => {
        // Pin the umask the exposure was reproduced under so a runner with a
        // stricter ambient umask still discriminates explicit 0600 from the
        // default 0666 masked down.
        originalUmask = process.umask(0o022);
        tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-perm-'));
        const dir = path.join(tempDir, 'subagents', 'sess-sec');
        jsonlPath = path.join(dir, 'agent-agent-sec.jsonl');
        streamPath = `${jsonlPath}.stream`;
        metaPath = path.join(dir, 'agent-agent-sec.meta.json');
      });

      afterEach(() => {
        process.umask(originalUmask);
        vi.restoreAllMocks();
        fs.rmSync(tempDir, { recursive: true, force: true });
      });

      it('creates canonical JSONL, stream, and meta files with 0600 permissions', () => {
        vi.useFakeTimers();
        try {
          writeAgentMeta(metaPath, sampleMeta());
          expect(fs.statSync(metaPath).mode & 0o777).toBe(0o600);

          const emitter = new AgentEventEmitter();
          const { cleanup } = attachJsonlTranscriptWriter(
            emitter,
            jsonlPath,
            makeOptions({ initialUserPrompt: 'secret prompt' }),
          );

          expect(fs.statSync(jsonlPath).mode & 0o777).toBe(0o600);

          emitter.emit(AgentEventType.STREAM_TEXT, {
            subagentId: 'agent-sec',
            text: 'live chunk',
            round: 1,
            timestamp: Date.now(),
          });
          vi.advanceTimersByTime(150);

          expect(fs.statSync(streamPath).mode & 0o777).toBe(0o600);
          cleanup();
          expect(fs.existsSync(streamPath)).toBe(false);
        } finally {
          vi.useRealTimers();
        }
      });

      it('creates the metadata temp file with 0600 before renaming it into place', () => {
        const observedTempModes: number[] = [];
        const realRenameSync = fs.renameSync.bind(fs);
        vi.spyOn(fs, 'renameSync').mockImplementation((oldPath, newPath) => {
          observedTempModes.push(fs.statSync(oldPath).mode & 0o777);
          realRenameSync(oldPath, newPath);
        });

        writeAgentMeta(metaPath, sampleMeta());

        expect(observedTempModes).toEqual([0o600]);
        expect(fs.statSync(metaPath).mode & 0o777).toBe(0o600);
      });

      it('tightens a pre-existing 0644 transcript before appending on resume', () => {
        fs.mkdirSync(path.dirname(jsonlPath), { recursive: true });
        const seedRecord = {
          uuid: 'seed-uuid-1',
          parentUuid: null,
          sessionId: 'sess-sec',
          timestamp: '2026-12-01T00:00:00.000Z',
          type: 'user',
          message: { role: 'user', parts: [{ text: 'first' }] },
        };
        fs.writeFileSync(jsonlPath, `${JSON.stringify(seedRecord)}\n`, {
          mode: 0o644,
        });
        fs.chmodSync(jsonlPath, 0o644);
        expect(fs.statSync(jsonlPath).mode & 0o777).toBe(0o644);

        // Witness the ordering the exposure depends on: the mode must be 0600
        // before the first resumed record is written, not only after cleanup.
        const firstWriteModes: number[] = [];
        const realWriteSync = fs.writeSync.bind(fs);
        vi.spyOn(fs, 'writeSync').mockImplementation((fd, ...args) => {
          firstWriteModes.push(fs.fstatSync(fd).mode & 0o777);
          return realWriteSync(fd, ...args);
        });

        const emitter = new AgentEventEmitter();
        const { cleanup } = attachJsonlTranscriptWriter(
          emitter,
          jsonlPath,
          makeOptions({
            appendToExisting: true,
            initialUserPrompt: 'resumed turn',
          }),
        );
        cleanup();

        expect(firstWriteModes).toEqual([0o600]);
        expect(fs.statSync(jsonlPath).mode & 0o777).toBe(0o600);
        const lines = fs
          .readFileSync(jsonlPath, 'utf8')
          .trim()
          .split('\n')
          .map((line) => JSON.parse(line) as ChatRecord);
        expect(lines).toHaveLength(2);
        expect(lines[0].uuid).toBe('seed-uuid-1');
        expect(lines[1].parentUuid).toBe('seed-uuid-1');
      });

      it('preserves owner bits and sticky bit when tightening existing transcripts', () => {
        fs.mkdirSync(path.dirname(jsonlPath), { recursive: true });
        fs.writeFileSync(jsonlPath, '', { mode: 0o755 });
        fs.chmodSync(jsonlPath, 0o755);

        const emitter1 = new AgentEventEmitter();
        const w1 = attachJsonlTranscriptWriter(
          emitter1,
          jsonlPath,
          makeOptions({
            appendToExisting: true,
            initialUserPrompt: 'keep exec',
          }),
        );
        w1.cleanup();
        expect(fs.statSync(jsonlPath).mode & 0o777).toBe(0o700);

        // Sticky bit + world-readable: clearing group/other must preserve 0o1000.
        const stickyPath = path.join(
          path.dirname(jsonlPath),
          'agent-sticky.jsonl',
        );
        fs.writeFileSync(stickyPath, '', { mode: 0o644 });
        fs.chmodSync(stickyPath, 0o1644);
        const stickyBefore = fs.statSync(stickyPath).mode & 0o7777;

        const emitter2 = new AgentEventEmitter();
        const w2 = attachJsonlTranscriptWriter(
          emitter2,
          stickyPath,
          makeOptions({
            appendToExisting: true,
            initialUserPrompt: 'keep sticky',
          }),
        );
        w2.cleanup();
        expect(fs.statSync(stickyPath).mode & 0o7777).toBe(
          stickyBefore & ~0o077,
        );
      });

      it('refuses a read-only 0444 transcript without widening owner permissions', () => {
        fs.mkdirSync(path.dirname(jsonlPath), { recursive: true });
        fs.writeFileSync(jsonlPath, 'immutable\n');
        fs.chmodSync(jsonlPath, 0o444);

        try {
          const emitter = new AgentEventEmitter();
          const { cleanup } = attachJsonlTranscriptWriter(
            emitter,
            jsonlPath,
            makeOptions({
              appendToExisting: true,
              initialUserPrompt: 'should fail',
            }),
          );
          cleanup();

          expect(fs.statSync(jsonlPath).mode & 0o777).toBe(0o444);
          expect(fs.readFileSync(jsonlPath, 'utf8')).toBe('immutable\n');
        } finally {
          fs.chmodSync(jsonlPath, 0o600);
        }
      });

      it('refuses symlinks for JSONL, stream, and meta without modifying the target', () => {
        vi.useFakeTimers();
        try {
          fs.mkdirSync(path.dirname(jsonlPath), { recursive: true });
          const targetJsonl = path.join(tempDir, 'target-jsonl.txt');
          const targetStream = path.join(tempDir, 'target-stream.txt');
          const targetMeta = path.join(tempDir, 'target-meta.txt');
          fs.writeFileSync(targetJsonl, 'untouched-jsonl');
          fs.writeFileSync(targetStream, 'untouched-stream');
          fs.writeFileSync(targetMeta, 'untouched-meta');
          fs.symlinkSync(targetJsonl, jsonlPath);
          fs.symlinkSync(targetStream, streamPath);
          fs.symlinkSync(targetMeta, metaPath);

          writeAgentMeta(metaPath, sampleMeta());
          const emitter = new AgentEventEmitter();
          const { cleanup } = attachJsonlTranscriptWriter(
            emitter,
            jsonlPath,
            makeOptions({
              appendToExisting: true,
              initialUserPrompt: 'blocked',
            }),
          );
          emitter.emit(AgentEventType.STREAM_TEXT, {
            subagentId: 'agent-sec',
            text: 'blocked-stream',
            round: 1,
            timestamp: Date.now(),
          });
          vi.advanceTimersByTime(150);
          cleanup();

          expect(fs.lstatSync(jsonlPath).isSymbolicLink()).toBe(true);
          expect(fs.lstatSync(streamPath).isSymbolicLink()).toBe(true);
          expect(fs.lstatSync(metaPath).isSymbolicLink()).toBe(true);
          expect(fs.readFileSync(targetJsonl, 'utf8')).toBe('untouched-jsonl');
          expect(fs.readFileSync(targetStream, 'utf8')).toBe(
            'untouched-stream',
          );
          expect(fs.readFileSync(targetMeta, 'utf8')).toBe('untouched-meta');
        } finally {
          vi.useRealTimers();
        }
      });

      it('refuses hard-linked JSONL, stream, and meta paths without modifying the peer link', () => {
        vi.useFakeTimers();
        try {
          fs.mkdirSync(path.dirname(jsonlPath), { recursive: true });
          const peerJsonl = path.join(tempDir, 'peer-jsonl.txt');
          const peerStream = path.join(tempDir, 'peer-stream.txt');
          const peerMeta = path.join(tempDir, 'peer-meta.txt');
          fs.writeFileSync(peerJsonl, 'peer-jsonl');
          fs.writeFileSync(peerStream, 'peer-stream');
          fs.writeFileSync(peerMeta, 'peer-meta');
          fs.linkSync(peerJsonl, jsonlPath);
          fs.linkSync(peerStream, streamPath);
          fs.linkSync(peerMeta, metaPath);

          writeAgentMeta(metaPath, sampleMeta());
          const emitter = new AgentEventEmitter();
          const { cleanup } = attachJsonlTranscriptWriter(
            emitter,
            jsonlPath,
            makeOptions({
              appendToExisting: true,
              initialUserPrompt: 'blocked-hardlink',
            }),
          );
          emitter.emit(AgentEventType.STREAM_TEXT, {
            subagentId: 'agent-sec',
            text: 'blocked-stream',
            round: 1,
            timestamp: Date.now(),
          });
          vi.advanceTimersByTime(150);
          cleanup();

          expect(fs.readFileSync(peerJsonl, 'utf8')).toBe('peer-jsonl');
          expect(fs.readFileSync(peerStream, 'utf8')).toBe('peer-stream');
          expect(fs.readFileSync(peerMeta, 'utf8')).toBe('peer-meta');

          // The stream and meta legs must still name the original peer entry:
          // unlinking or renaming over the link would drop nlink to 1 while
          // the peer bytes stayed intact, so the content checks alone do not
          // witness the nlink guard.
          for (const [linkPath, peerPath] of [
            [jsonlPath, peerJsonl],
            [streamPath, peerStream],
            [metaPath, peerMeta],
          ] as const) {
            const linkStats = fs.lstatSync(linkPath, { bigint: true });
            const peerStats = fs.lstatSync(peerPath, { bigint: true });
            expect(linkStats.nlink).toBe(2n);
            expect(linkStats.ino).toBe(peerStats.ino);
          }
        } finally {
          vi.useRealTimers();
        }
      });

      it('refuses FIFO and directory paths without blocking or modifying them', () => {
        vi.useFakeTimers();
        try {
          fs.mkdirSync(path.dirname(jsonlPath), { recursive: true });
          execFileSync('mkfifo', [jsonlPath]);
          execFileSync('mkfifo', [streamPath]);
          fs.mkdirSync(metaPath);

          writeAgentMeta(metaPath, sampleMeta());
          const emitter = new AgentEventEmitter();
          const { cleanup } = attachJsonlTranscriptWriter(
            emitter,
            jsonlPath,
            makeOptions({
              appendToExisting: true,
              initialUserPrompt: 'blocked-fifo',
            }),
          );
          emitter.emit(AgentEventType.STREAM_TEXT, {
            subagentId: 'agent-sec',
            text: 'blocked-stream',
            round: 1,
            timestamp: Date.now(),
          });
          vi.advanceTimersByTime(150);
          cleanup();

          expect(fs.lstatSync(jsonlPath).isFIFO()).toBe(true);
          expect(fs.lstatSync(streamPath).isFIFO()).toBe(true);
          expect(fs.lstatSync(metaPath).isDirectory()).toBe(true);
        } finally {
          vi.useRealTimers();
        }
      });

      it('refuses unowned and inode-0 paths without modifying them', () => {
        fs.mkdirSync(path.dirname(jsonlPath), { recursive: true });
        fs.writeFileSync(jsonlPath, 'original\n', { mode: 0o644 });
        const realLstatSync = fs.lstatSync.bind(fs);
        const uid =
          typeof process.geteuid === 'function' ? process.geteuid() : 0;

        // Unowned file (different uid)
        const lstatSpy = vi
          .spyOn(fs, 'lstatSync')
          .mockImplementation((target, opts) => {
            const stats = realLstatSync(target, opts as { bigint: true });
            if (String(target) === jsonlPath) {
              return Object.assign(
                Object.create(Object.getPrototypeOf(stats)),
                stats,
                { uid: BigInt(uid + 1) },
              );
            }
            return stats;
          });

        const emitter1 = new AgentEventEmitter();
        const w1 = attachJsonlTranscriptWriter(
          emitter1,
          jsonlPath,
          makeOptions({ initialUserPrompt: 'unowned' }),
        );
        w1.cleanup();
        expect(fs.readFileSync(jsonlPath, 'utf8')).toBe('original\n');

        // Unverifiable inode (ino === 0n)
        lstatSpy.mockImplementation((target, opts) => {
          const stats = realLstatSync(target, opts as { bigint: true });
          if (String(target) === jsonlPath) {
            return Object.assign(
              Object.create(Object.getPrototypeOf(stats)),
              stats,
              { ino: 0n },
            );
          }
          return stats;
        });

        const emitter2 = new AgentEventEmitter();
        const w2 = attachJsonlTranscriptWriter(
          emitter2,
          jsonlPath,
          makeOptions({ initialUserPrompt: 'inode-zero' }),
        );
        w2.cleanup();
        expect(fs.readFileSync(jsonlPath, 'utf8')).toBe('original\n');
      });

      it('removes the entry it created when post-create verification refuses it', () => {
        fs.mkdirSync(path.dirname(jsonlPath), { recursive: true });
        // The refusal (here: the created handle looks hard-linked) leaves the
        // path identity verifiable, so the cleanup can prove the entry at the
        // path is the one this call created and must remove it.
        const realFstatSync = fs.fstatSync.bind(fs);
        vi.spyOn(fs, 'fstatSync').mockImplementation((fd, opts) => {
          const stats = realFstatSync(
            fd,
            opts as { bigint?: boolean } | undefined,
          );
          if (opts && (opts as { bigint?: boolean }).bigint) {
            return Object.assign(
              Object.create(Object.getPrototypeOf(stats)),
              stats,
              { nlink: 2n },
            );
          }
          return stats;
        });

        const emitter = new AgentEventEmitter();
        const { cleanup } = attachJsonlTranscriptWriter(
          emitter,
          jsonlPath,
          makeOptions({ initialUserPrompt: 'hardlinked-create' }),
        );
        cleanup();

        expect(fs.existsSync(jsonlPath)).toBe(false);
      });

      it('leaves a swapped-in own file in place when the created entry inode is unverifiable', () => {
        fs.mkdirSync(path.dirname(jsonlPath), { recursive: true });
        const victimPath = path.join(tempDir, 'victim.jsonl');
        fs.writeFileSync(victimPath, 'victim-bytes', { mode: 0o600 });

        // Inode-0 volume: neither the created handle nor the entry at the
        // path can prove identity. The first post-create fstat also swaps an
        // own regular file onto the path — the open→verify window swap.
        const realFstatSync = fs.fstatSync.bind(fs);
        let swapped = false;
        vi.spyOn(fs, 'fstatSync').mockImplementation((fd, opts) => {
          const stats = realFstatSync(
            fd,
            opts as { bigint?: boolean } | undefined,
          );
          if (opts && (opts as { bigint?: boolean }).bigint) {
            if (!swapped) {
              swapped = true;
              fs.renameSync(victimPath, jsonlPath);
            }
            return Object.assign(
              Object.create(Object.getPrototypeOf(stats)),
              stats,
              { ino: 0n },
            );
          }
          return stats;
        });

        // The cleanup lstat observes the swapped-in victim, also with
        // inode 0. An unlink proceeding on type/dev/nlink/uid alone
        // (identity unverifiable) deletes the victim; the guarded one
        // leaves it.
        const realLstatSync = fs.lstatSync.bind(fs);
        vi.spyOn(fs, 'lstatSync').mockImplementation((target, opts) => {
          const stats = realLstatSync(target, opts as { bigint: true });
          if (String(target) === jsonlPath && swapped) {
            return Object.assign(
              Object.create(Object.getPrototypeOf(stats)),
              stats,
              { ino: 0n },
            );
          }
          return stats;
        });

        const emitter = new AgentEventEmitter();
        const { cleanup } = attachJsonlTranscriptWriter(
          emitter,
          jsonlPath,
          makeOptions({ initialUserPrompt: 'inode-zero-swap' }),
        );
        cleanup();

        expect(fs.existsSync(jsonlPath)).toBe(true);
        expect(fs.readFileSync(jsonlPath, 'utf8')).toBe('victim-bytes');
      });

      it('retries a transient stream open failure instead of disabling streaming', () => {
        vi.useFakeTimers();
        try {
          fs.mkdirSync(path.dirname(jsonlPath), { recursive: true });
          const emitter = new AgentEventEmitter();
          const { cleanup } = attachJsonlTranscriptWriter(
            emitter,
            jsonlPath,
            makeOptions({}),
          );

          vi.spyOn(fs, 'openSync').mockImplementationOnce(() => {
            throw Object.assign(new Error('too many open files'), {
              code: 'EMFILE',
            });
          });

          emitter.emit(AgentEventType.STREAM_TEXT, {
            subagentId: 'agent-sec',
            text: 'first chunk',
            round: 1,
            timestamp: Date.now(),
          });
          vi.advanceTimersByTime(150);

          emitter.emit(AgentEventType.STREAM_TEXT, {
            subagentId: 'agent-sec',
            text: 'second chunk',
            round: 2,
            timestamp: Date.now(),
          });
          vi.advanceTimersByTime(150);

          const raw = fs.readFileSync(streamPath, 'utf8');
          expect(raw).toContain('second chunk');
          expect(raw).not.toContain('first chunk');

          cleanup();
        } finally {
          vi.useRealTimers();
        }
      });

      it('streams anyway when the stale sidecar removal fails with a transient error', () => {
        vi.useFakeTimers();
        try {
          fs.mkdirSync(path.dirname(jsonlPath), { recursive: true });
          fs.writeFileSync(streamPath, 'stale-bytes', { mode: 0o600 });
          // The attach-time removal fails with a benign errno (directory not
          // writable, scanner lock, …). That must NOT disable streaming: the
          // first flush opens and truncates the existing sidecar instead.
          const unlinkSpy = vi
            .spyOn(fs, 'unlinkSync')
            .mockImplementation((target) => {
              if (String(target) === streamPath) {
                throw Object.assign(new Error('operation not permitted'), {
                  code: 'EPERM',
                });
              }
              throw new Error(`unexpected unlinkSync(${String(target)})`);
            });

          const emitter = new AgentEventEmitter();
          const { cleanup } = attachJsonlTranscriptWriter(
            emitter,
            jsonlPath,
            makeOptions({}),
          );

          emitter.emit(AgentEventType.STREAM_TEXT, {
            subagentId: 'agent-sec',
            text: 'live chunk',
            round: 1,
            timestamp: Date.now(),
          });
          vi.advanceTimersByTime(150);

          const raw = fs.readFileSync(streamPath, 'utf8');
          expect(raw).toContain('live chunk');
          expect(raw).not.toContain('stale-bytes');

          unlinkSpy.mockRestore();
          cleanup();
        } finally {
          vi.useRealTimers();
        }
      });

      it('latches a permanent stream refusal instead of retrying every flush', () => {
        vi.useFakeTimers();
        try {
          fs.mkdirSync(path.dirname(jsonlPath), { recursive: true });
          const targetPath = path.join(tempDir, 'stream-target.txt');
          fs.writeFileSync(targetPath, 'target-bytes');
          const emitter = new AgentEventEmitter();
          const { cleanup } = attachJsonlTranscriptWriter(
            emitter,
            jsonlPath,
            makeOptions({}),
          );

          // Symlink planted AFTER the attach-time removal, before the first
          // flush: the refusal is permanent, so only the first flush may
          // attempt the open; retrying every ~100 ms just re-warns.
          fs.symlinkSync(targetPath, streamPath);

          let streamLstatCalls = 0;
          const realLstatSync = fs.lstatSync.bind(fs);
          vi.spyOn(fs, 'lstatSync').mockImplementation((target, opts) => {
            if (String(target) === streamPath) streamLstatCalls += 1;
            return realLstatSync(target, opts as { bigint: true });
          });

          emitter.emit(AgentEventType.STREAM_TEXT, {
            subagentId: 'agent-sec',
            text: 'first chunk',
            round: 1,
            timestamp: Date.now(),
          });
          vi.advanceTimersByTime(150);
          emitter.emit(AgentEventType.STREAM_TEXT, {
            subagentId: 'agent-sec',
            text: 'second chunk',
            round: 2,
            timestamp: Date.now(),
          });
          vi.advanceTimersByTime(150);

          expect(streamLstatCalls).toBe(1);
          expect(fs.lstatSync(streamPath).isSymbolicLink()).toBe(true);

          cleanup();
          expect(fs.lstatSync(streamPath).isSymbolicLink()).toBe(true);
          expect(fs.readFileSync(targetPath, 'utf8')).toBe('target-bytes');
        } finally {
          vi.useRealTimers();
        }
      });

      it('refuses a transcript whose identity changes between pre-open lstat and open', () => {
        fs.mkdirSync(path.dirname(jsonlPath), { recursive: true });
        fs.writeFileSync(jsonlPath, 'original\n', { mode: 0o644 });

        const realFstatSync = fs.fstatSync.bind(fs);
        vi.spyOn(fs, 'fstatSync').mockImplementation((fd, opts) => {
          const stats = realFstatSync(
            fd,
            opts as { bigint?: boolean } | undefined,
          );
          if (opts && (opts as { bigint?: boolean }).bigint) {
            return Object.assign(
              Object.create(Object.getPrototypeOf(stats)),
              stats,
              { ino: (stats.ino as bigint) + 1n },
            );
          }
          return stats;
        });

        // Perturb lstatSync from the second call onward as well, so the path
        // view agrees with the perturbed handle and ONLY the
        // before-vs-opened comparison can refuse: with fstatSync alone
        // perturbed, deleting `if (!isSameFile(before, opened))` stays green
        // because assertPathStillNamesHandle re-lstats the REAL inode and
        // produces the same refusal. With both perturbed, that deletion lets
        // the writer append and this test goes red.
        let jsonlLstatCalls = 0;
        const realLstatSync = fs.lstatSync.bind(fs);
        vi.spyOn(fs, 'lstatSync').mockImplementation((target, opts) => {
          if (String(target) === jsonlPath) jsonlLstatCalls += 1;
          const stats = realLstatSync(target, opts as { bigint: true });
          if (String(target) === jsonlPath && jsonlLstatCalls >= 2) {
            return Object.assign(
              Object.create(Object.getPrototypeOf(stats)),
              stats,
              { ino: (stats.ino as bigint) + 1n },
            );
          }
          return stats;
        });

        const emitter = new AgentEventEmitter();
        const { cleanup } = attachJsonlTranscriptWriter(
          emitter,
          jsonlPath,
          makeOptions({
            appendToExisting: true,
            initialUserPrompt: 'blocked-swap',
          }),
        );
        cleanup();

        expect(fs.readFileSync(jsonlPath, 'utf8')).toBe('original\n');
      });

      it('refuses a transcript whose path identity changes after the open', () => {
        fs.mkdirSync(path.dirname(jsonlPath), { recursive: true });
        fs.writeFileSync(jsonlPath, 'original\n', { mode: 0o644 });

        let jsonlLstatCalls = 0;
        const realLstatSync = fs.lstatSync.bind(fs);
        vi.spyOn(fs, 'lstatSync').mockImplementation((target, opts) => {
          if (String(target) === jsonlPath) jsonlLstatCalls += 1;
          const stats = realLstatSync(target, opts as { bigint: true });
          if (String(target) === jsonlPath && jsonlLstatCalls >= 2) {
            return Object.assign(
              Object.create(Object.getPrototypeOf(stats)),
              stats,
              { ino: (stats.ino as bigint) + 1n },
            );
          }
          return stats;
        });

        const emitter = new AgentEventEmitter();
        const { cleanup } = attachJsonlTranscriptWriter(
          emitter,
          jsonlPath,
          makeOptions({
            appendToExisting: true,
            initialUserPrompt: 'blocked-swap',
          }),
        );
        cleanup();

        expect(fs.readFileSync(jsonlPath, 'utf8')).toBe('original\n');
      });
    },
  );
});
