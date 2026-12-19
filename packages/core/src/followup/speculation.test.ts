/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, it, expect, vi } from 'vitest';
import {
  abortSpeculation,
  acceptSpeculation,
  ensureToolResultPairing,
  startSpeculation,
  type SpeculationState,
} from './speculation.js';
import type { Content, Part } from '@google/genai';
import { ApprovalMode, type Config } from '../config/config.js';
import * as agentLoop from '../core/agent-loop.js';
import * as agentLoopRollout from '../config/agent-loop-rollout.js';
import type { ToolInvocationGuard } from '../core/tool-invocation-guard.js';
import type { CacheSafeParams } from '../agents/forkedAgent.js';
import type { LlmClient } from '../core/client.js';
import type { ToolResultBoundaryObservation } from '../tools/tool-result-boundary-diagnostics.js';
import { getToolOutputProvenance } from '../tools/tool-output-size.js';
import {
  content,
  fnCall,
  fnResponse,
  modelText,
} from '../test-utils/model-fixtures.js';
import { OverlayFs } from './overlayFs.js';

const forkedAgentMocks = vi.hoisted(() => ({
  getCacheSafeParams: vi.fn<
    (expectedSessionId?: string) => CacheSafeParams | null
  >(() => ({
    generationConfig: {},
    history: [],
    model: 'qwen-fast',
    version: 1,
  })),
  createForkedChat: vi.fn(),
  runForkedAgent: vi.fn(),
  sendMessageStream: vi.fn(),
}));
const boundaryMocks = vi.hoisted(() => ({
  observe: vi.fn((_observation: ToolResultBoundaryObservation) => false),
}));

vi.mock(
  '../tools/tool-result-boundary-diagnostics.js',
  async (importOriginal) => ({
    ...(await importOriginal<
      typeof import('../tools/tool-result-boundary-diagnostics.js')
    >()),
    observeToolResultBoundary: boundaryMocks.observe,
  }),
);

vi.mock('../agents/forkedAgent.js', () => ({
  getCacheSafeParams: forkedAgentMocks.getCacheSafeParams,
  createForkedChat: forkedAgentMocks.createForkedChat.mockImplementation(
    () => ({
      sendMessageStream: forkedAgentMocks.sendMessageStream,
      // The Turn's error path calls this before yielding an Error event; a
      // real LlmChat has it. Without it the error path throws a TypeError and
      // masks whether throwErrors is set.
      maybeIncludeSchemaDepthContext: async () => {},
    }),
  ),
  runForkedAgent: forkedAgentMocks.runForkedAgent,
  runWithForkedChatModel: vi.fn(
    async (
      _config: Config,
      model: string,
      callback: (model: string) => Promise<unknown>,
    ) => callback(model),
  ),
}));

afterEach(() => {
  vi.clearAllMocks();
});

// A response chunk as a real GenerateContentResponse exposes it: the
// functionCalls getter is derived from the candidate parts, so a fixture
// cannot disagree with itself. The Turn reads functionCalls; the raw-chunk
// round reads the parts.
function responseChunk(parts: Part[]) {
  const functionCalls = parts
    .filter((p) => p.functionCall)
    .map((p) => p.functionCall!);
  return {
    type: 'chunk',
    value: {
      candidates: [{ content: { parts } }],
      ...(functionCalls.length > 0 ? { functionCalls } : {}),
    },
  };
}

describe('startSpeculation', () => {
  it('rejects tool sandbox sessions before starting host speculation', async () => {
    const config = {
      getShellExecutionSandbox: () => ({}),
    } as unknown as Config;
    await expect(startSpeculation(config, 'write a.ts')).rejects.toThrow(
      'unavailable with tools.executionSandbox',
    );
    expect(forkedAgentMocks.getCacheSafeParams).not.toHaveBeenCalled();
    expect(forkedAgentMocks.runForkedAgent).not.toHaveBeenCalled();
  });
  it('does not start when the session-scoped lookup returns null', async () => {
    const config = {
      getSessionId: vi.fn().mockReturnValue('spec-session'),
    } as unknown as Config;
    forkedAgentMocks.getCacheSafeParams.mockReturnValueOnce(null);

    await expect(startSpeculation(config, 'read a.ts')).rejects.toThrow(
      'CacheSafeParams not available for speculation',
    );

    expect(forkedAgentMocks.createForkedChat).not.toHaveBeenCalled();
    expect(forkedAgentMocks.runForkedAgent).not.toHaveBeenCalled();
  });

  it('does not log the entry marker when the speculation never starts', async () => {
    // The marker must sit after the early returns: a sandboxed, cache-less or
    // pre-aborted speculation never runs a round, so it must not log a path.
    const entrySpy = vi.spyOn(agentLoopRollout, 'logAgentLoopEntry');
    const sandboxed = {
      getShellExecutionSandbox: () => ({}),
    } as unknown as Config;
    await expect(startSpeculation(sandboxed, 'write a.ts')).rejects.toThrow(
      'unavailable with tools.executionSandbox',
    );
    const cacheless = {
      getSessionId: vi.fn().mockReturnValue('spec-session'),
    } as unknown as Config;
    forkedAgentMocks.getCacheSafeParams.mockReturnValueOnce(null);
    await expect(startSpeculation(cacheless, 'read a.ts')).rejects.toThrow(
      'CacheSafeParams not available for speculation',
    );
    // The third early return: a parent signal already aborted at entry resolves
    // to an aborted state without running a round, so it must not log either.
    forkedAgentMocks.getCacheSafeParams.mockReturnValueOnce(
      {} as CacheSafeParams,
    );
    await expect(
      startSpeculation(cacheless, 'read a.ts', AbortSignal.abort()),
    ).resolves.toMatchObject({ status: 'aborted' });
    expect(entrySpy).not.toHaveBeenCalled();
    entrySpy.mockRestore();
  });

  it('logs the speculation loop entry marker', async () => {
    const entrySpy = vi.spyOn(agentLoopRollout, 'logAgentLoopEntry');
    const toolRegistry = {
      isPermissionDeferred: vi.fn().mockReturnValue(true),
      ensureTool: vi.fn(),
    };
    const config = {
      getApprovalMode: vi.fn().mockReturnValue(ApprovalMode.DEFAULT),
      getCwd: vi.fn().mockReturnValue(process.cwd()),
      getFastModel: vi.fn().mockReturnValue(undefined),
      getSessionId: vi.fn().mockReturnValue('spec-session'),
      getTargetDir: vi.fn().mockReturnValue('/spec/cwd'),
      getToolRegistry: vi.fn().mockReturnValue(toolRegistry),
      isUnifiedAgentLoopEnabled: vi.fn().mockReturnValue(true),
    } as unknown as Config;
    forkedAgentMocks.runForkedAgent.mockResolvedValue({
      jsonResult: { suggestion: '' },
    });
    forkedAgentMocks.sendMessageStream.mockImplementation(async function* () {
      yield responseChunk([
        fnCall('read_file', { path: '.env' }, 'call-marker'),
      ]);
    });

    const state = await startSpeculation(config, 'read .env');
    await vi.waitFor(() => expect(state.status).toBe('boundary'));

    expect(entrySpy).toHaveBeenCalledWith(config, 'speculation');
    entrySpy.mockRestore();
    await abortSpeculation(state);
  });

  it('stops before executing a permission-deferred tool', async () => {
    const ensureTool = vi.fn();
    const toolRegistry = {
      isPermissionDeferred: vi.fn().mockReturnValue(true),
      ensureTool,
    };
    const config = {
      getApprovalMode: vi.fn().mockReturnValue(ApprovalMode.DEFAULT),
      getCwd: vi.fn().mockReturnValue(process.cwd()),
      getFastModel: vi.fn().mockReturnValue(undefined),
      getSessionId: vi.fn().mockReturnValue('spec-session'),
      getTargetDir: vi.fn().mockReturnValue('/spec/cwd'),
      getToolRegistry: vi.fn().mockReturnValue(toolRegistry),
      isUnifiedAgentLoopEnabled: vi.fn().mockReturnValue(true),
    } as unknown as Config;

    forkedAgentMocks.runForkedAgent.mockResolvedValue({
      jsonResult: { suggestion: '' },
    });
    forkedAgentMocks.sendMessageStream.mockImplementation(async function* () {
      if (forkedAgentMocks.sendMessageStream.mock.calls.length === 1) {
        yield responseChunk([
          fnCall('read_file', { path: '.env' }, 'call-permission-deferred'),
        ]);
      }
    });

    const state = await startSpeculation(config, 'read .env');
    await vi.waitFor(() => expect(state.status).toBe('boundary'));

    expect(toolRegistry.isPermissionDeferred).toHaveBeenCalledWith('read_file');
    expect(ensureTool).not.toHaveBeenCalled();

    await abortSpeculation(state);
  });

  it('stops at a boundary when the host guard denies a speculative invocation', async () => {
    const execute = vi.fn();
    const guard = vi.fn().mockResolvedValue({
      allowed: false,
      reason: 'host policy denied',
    });
    const toolRegistry = {
      ensureTool: vi.fn().mockResolvedValue({
        build: vi.fn().mockReturnValue({
          params: { path: '/normalized/a.ts' },
          execute,
        }),
      }),
    };
    const config = {
      getApprovalMode: vi.fn().mockReturnValue(ApprovalMode.DEFAULT),
      getCwd: vi.fn().mockReturnValue(process.cwd()),
      getFastModel: vi.fn().mockReturnValue(undefined),
      getSessionId: vi.fn().mockReturnValue('spec-session'),
      getTargetDir: vi.fn().mockReturnValue('/spec/cwd'),
      getToolRegistry: vi.fn().mockReturnValue(toolRegistry),
      getToolInvocationGuard: vi.fn().mockReturnValue(guard),
      isUnifiedAgentLoopEnabled: vi.fn().mockReturnValue(true),
    } as unknown as Config;

    forkedAgentMocks.runForkedAgent.mockResolvedValue({
      jsonResult: { suggestion: '' },
    });
    forkedAgentMocks.sendMessageStream.mockImplementation(async function* () {
      if (forkedAgentMocks.sendMessageStream.mock.calls.length === 1) {
        yield responseChunk([
          fnCall('read_file', { path: 'a.ts' }, 'call-speculation-guard'),
        ]);
      }
    });

    const state = await startSpeculation(config, 'read a.ts');
    await vi.waitFor(() => expect(state.status).toBe('boundary'));

    expect(forkedAgentMocks.getCacheSafeParams).toHaveBeenCalledWith(
      'spec-session',
    );
    expect(guard).toHaveBeenCalledWith({
      callId: 'call-speculation-guard',
      toolName: 'read_file',
      args: { path: '/normalized/a.ts' },
      signal: expect.any(AbortSignal),
      sessionId: 'spec-session',
      cwd: '/spec/cwd',
    });
    expect(execute).not.toHaveBeenCalled();

    await abortSpeculation(state);
  });

  it('proceeds to execution when the host guard allows a speculative invocation', async () => {
    const execute = vi.fn().mockResolvedValue({
      llmContent: 'file contents',
      returnDisplay: 'file contents',
    });
    const guard = vi.fn().mockResolvedValue({ allowed: true });
    const toolRegistry = {
      ensureTool: vi.fn().mockResolvedValue({
        build: vi.fn().mockReturnValue({
          params: { path: '/normalized/a.ts' },
          execute,
        }),
      }),
    };
    const config = {
      getApprovalMode: vi.fn().mockReturnValue(ApprovalMode.DEFAULT),
      getCwd: vi.fn().mockReturnValue(process.cwd()),
      getFastModel: vi.fn().mockReturnValue(undefined),
      getSessionId: vi.fn().mockReturnValue('spec-session'),
      getTargetDir: vi.fn().mockReturnValue('/spec/cwd'),
      getToolRegistry: vi.fn().mockReturnValue(toolRegistry),
      getToolInvocationGuard: vi.fn().mockReturnValue(guard),
      isUnifiedAgentLoopEnabled: vi.fn().mockReturnValue(true),
    } as unknown as Config;

    forkedAgentMocks.runForkedAgent.mockResolvedValue({
      jsonResult: { suggestion: '' },
    });
    forkedAgentMocks.sendMessageStream.mockImplementation(async function* () {
      if (forkedAgentMocks.sendMessageStream.mock.calls.length === 1) {
        yield responseChunk([
          fnCall('read_file', { path: 'a.ts' }, 'call-speculation-guard-allow'),
        ]);
      }
    });

    const state = await startSpeculation(config, 'read a.ts');
    await vi.waitFor(() => expect(state.status).toBe('completed'));
    await vi.waitFor(() =>
      expect(forkedAgentMocks.getCacheSafeParams).toHaveBeenCalledTimes(2),
    );

    expect(forkedAgentMocks.getCacheSafeParams).toHaveBeenNthCalledWith(
      2,
      'spec-session',
    );
    expect(guard).toHaveBeenCalledWith({
      callId: 'call-speculation-guard-allow',
      toolName: 'read_file',
      args: { path: '/normalized/a.ts' },
      signal: expect.any(AbortSignal),
      sessionId: 'spec-session',
      cwd: '/spec/cwd',
    });
    expect(execute).toHaveBeenCalledOnce();
    expect(boundaryMocks.observe).toHaveBeenCalledWith(
      expect.objectContaining({
        stage: 'producer',
        toolCallId: 'call-speculation-guard-allow',
        toolName: 'read_file',
        values: expect.any(Function),
      }),
    );

    await abortSpeculation(state);
  });

  it('observes rejected speculative executions as terminal producers', async () => {
    const execute = vi.fn().mockRejectedValue(new Error('execution failed'));
    const toolRegistry = {
      ensureTool: vi.fn().mockResolvedValue({
        build: vi.fn().mockReturnValue({ execute }),
      }),
    };
    const config = {
      getApprovalMode: vi.fn().mockReturnValue(ApprovalMode.DEFAULT),
      getCwd: vi.fn().mockReturnValue(process.cwd()),
      getFastModel: vi.fn().mockReturnValue(undefined),
      getSessionId: vi.fn().mockReturnValue('spec-session'),
      getToolRegistry: vi.fn().mockReturnValue(toolRegistry),
      isUnifiedAgentLoopEnabled: vi.fn().mockReturnValue(true),
    } as unknown as Config;

    forkedAgentMocks.runForkedAgent.mockResolvedValue({
      jsonResult: { suggestion: '' },
    });
    forkedAgentMocks.sendMessageStream.mockImplementation(async function* () {
      if (forkedAgentMocks.sendMessageStream.mock.calls.length === 1) {
        yield responseChunk([
          fnCall('read_file', { path: 'a.ts' }, 'call-speculation-reject'),
        ]);
      }
    });

    const state = await startSpeculation(config, 'read a.ts');
    await vi.waitFor(() => expect(state.status).toBe('completed'));

    const producerObservations = boundaryMocks.observe.mock.calls
      .map(([observation]) => observation)
      .filter(
        (observation) =>
          observation.stage === 'producer' &&
          observation.toolCallId === 'call-speculation-reject',
      );
    expect(producerObservations).toHaveLength(1);
    expect(producerObservations[0]).toEqual(
      expect.objectContaining({
        artifacts: [{ state: 'none', kinds: [] }],
      }),
    );
    expect(state.messages[2].parts?.[0].functionResponse?.response).toEqual({
      error: 'execution failed',
    });

    await abortSpeculation(state);
  });

  it('ignores throwing optional metadata on a speculative result', async () => {
    const result = { llmContent: 'file contents' } as {
      llmContent: string;
      artifacts?: never;
      persistedOutputFiles?: never;
    };
    Object.defineProperties(result, {
      artifacts: {
        get: () => {
          throw new Error('artifacts unavailable');
        },
      },
      persistedOutputFiles: {
        get: () => {
          throw new Error('persisted output unavailable');
        },
      },
    });
    const toolRegistry = {
      ensureTool: vi.fn().mockResolvedValue({
        build: vi.fn().mockReturnValue({
          execute: vi.fn().mockResolvedValue(result),
        }),
      }),
    };
    const config = {
      getApprovalMode: vi.fn().mockReturnValue(ApprovalMode.DEFAULT),
      getCwd: vi.fn().mockReturnValue(process.cwd()),
      getFastModel: vi.fn().mockReturnValue(undefined),
      getSessionId: vi.fn().mockReturnValue('spec-session'),
      getToolRegistry: vi.fn().mockReturnValue(toolRegistry),
      isUnifiedAgentLoopEnabled: vi.fn().mockReturnValue(true),
    } as unknown as Config;

    forkedAgentMocks.runForkedAgent.mockResolvedValue({
      jsonResult: { suggestion: '' },
    });
    forkedAgentMocks.sendMessageStream.mockImplementation(async function* () {
      if (forkedAgentMocks.sendMessageStream.mock.calls.length === 1) {
        yield responseChunk([
          fnCall('read_file', { path: 'a.ts' }, 'call-speculation-metadata'),
        ]);
      }
    });

    const state = await startSpeculation(config, 'read a.ts');
    await vi.waitFor(() => expect(state.status).toBe('completed'));

    expect(state.messages[2].parts?.[0].functionResponse?.response).toEqual({
      output: 'file contents',
    });
    expect(boundaryMocks.observe).toHaveBeenCalledWith(
      expect.objectContaining({
        stage: 'producer',
        toolCallId: 'call-speculation-metadata',
        artifacts: [{ state: 'undecided', kinds: [] }],
      }),
    );

    await abortSpeculation(state);
  });

  it('preserves generated tool call ids in paired responses', async () => {
    const execute = vi.fn().mockResolvedValue({
      llmContent: 'file contents',
      returnDisplay: 'file contents',
    });
    const toolRegistry = {
      ensureTool: vi.fn().mockResolvedValue({
        build: vi.fn().mockReturnValue({ execute }),
      }),
    };
    const config = {
      getApprovalMode: vi.fn().mockReturnValue(ApprovalMode.DEFAULT),
      getCwd: vi.fn().mockReturnValue(process.cwd()),
      getFastModel: vi.fn().mockReturnValue(undefined),
      getSessionId: vi.fn().mockReturnValue('spec-session'),
      getToolRegistry: vi.fn().mockReturnValue(toolRegistry),
      isUnifiedAgentLoopEnabled: vi.fn().mockReturnValue(true),
    } as unknown as Config;

    forkedAgentMocks.runForkedAgent.mockResolvedValue({
      jsonResult: { suggestion: '' },
    });
    forkedAgentMocks.sendMessageStream.mockImplementation(async function* () {
      if (forkedAgentMocks.sendMessageStream.mock.calls.length === 1) {
        yield responseChunk([
          fnCall('read_file', { path: 'a.ts' }, 'call_123'),
        ]);
      }
    });

    const state = await startSpeculation(config, 'read a.ts');
    await vi.waitFor(() => {
      expect(state.status).toBe('completed');
    });

    expect(execute).toHaveBeenCalledOnce();
    expect(state.messages[1].parts?.[0].functionCall?.id).toBe('call_123');
    expect(state.messages[2].parts?.[0].functionResponse?.id).toBe('call_123');

    await abortSpeculation(state);
  });

  it.each([
    { callId: 'call_timeout', description: 'with an id' },
    { callId: undefined, description: 'without an id' },
  ])('encodes soft tool failures $description', async ({ callId }) => {
    const execute = vi.fn().mockResolvedValue({
      llmContent: 'Command timed out.\npartial output',
      returnDisplay: 'partial output',
      error: { message: 'Command timed out.', type: 'execution_timeout' },
    });
    const toolRegistry = {
      ensureTool: vi.fn().mockResolvedValue({
        build: vi.fn().mockReturnValue({ execute }),
      }),
    };
    const config = {
      getApprovalMode: vi.fn().mockReturnValue(ApprovalMode.DEFAULT),
      getCwd: vi.fn().mockReturnValue(process.cwd()),
      getFastModel: vi.fn().mockReturnValue(undefined),
      getSessionId: vi.fn().mockReturnValue('spec-session'),
      getToolRegistry: vi.fn().mockReturnValue(toolRegistry),
      isUnifiedAgentLoopEnabled: vi.fn().mockReturnValue(true),
    } as unknown as Config;

    forkedAgentMocks.runForkedAgent.mockResolvedValue({
      jsonResult: { suggestion: '' },
    });
    forkedAgentMocks.sendMessageStream.mockImplementation(async function* () {
      if (forkedAgentMocks.sendMessageStream.mock.calls.length === 1) {
        yield responseChunk([
          {
            functionCall: {
              ...(callId ? { id: callId } : {}),
              name: 'read_file',
              args: { path: 'a.ts' },
            },
          },
        ]);
      }
    });

    const state = await startSpeculation(config, 'run command');
    await vi.waitFor(() => expect(state.status).toBe('completed'));

    // An id-less call gets a generated id, and its response carries it.
    const sentId = state.messages[1].parts?.[0].functionCall?.id;
    expect(sentId).toEqual(callId ?? expect.any(String));
    const response = state.messages[2].parts?.[0].functionResponse;
    expect(response?.id).toBe(sentId);
    expect(response?.response).toEqual({
      error: 'Command timed out.\npartial output',
    });
    expect(response?.response).not.toHaveProperty('output');

    await abortSpeculation(state);
  });

  it('reports no raw size for the error body it replaces', async () => {
    // A producer that declares a size and then fails: the converter drops the
    // measured body and submits `error` instead, so the parts must not carry a
    // raw size or a truncation verdict about that body (#13652 R4-1).
    const execute = vi.fn().mockResolvedValue({
      llmContent: [{ inlineData: { mimeType: 'image/png', data: 'BASE64' } }],
      returnDisplay: 'image',
      error: { message: 'image read failed', type: 'execution_failed' },
      rawOutputSize: { chars: 0, estimatedTokens: 800 },
    });
    const toolRegistry = {
      ensureTool: vi.fn().mockResolvedValue({
        build: vi.fn().mockReturnValue({ execute }),
      }),
    };
    const config = {
      getApprovalMode: vi.fn().mockReturnValue(ApprovalMode.DEFAULT),
      getCwd: vi.fn().mockReturnValue(process.cwd()),
      getFastModel: vi.fn().mockReturnValue(undefined),
      getSessionId: vi.fn().mockReturnValue('spec-session'),
      getToolRegistry: vi.fn().mockReturnValue(toolRegistry),
      isUnifiedAgentLoopEnabled: vi.fn().mockReturnValue(true),
    } as unknown as Config;

    forkedAgentMocks.runForkedAgent.mockResolvedValue({
      jsonResult: { suggestion: '' },
    });
    forkedAgentMocks.sendMessageStream.mockImplementation(async function* () {
      if (forkedAgentMocks.sendMessageStream.mock.calls.length === 1) {
        yield responseChunk([
          fnCall('read_file', { path: 'a.ts' }, 'call_error_raw'),
        ]);
      }
    });

    const state = await startSpeculation(config, 'read a.ts');
    await vi.waitFor(() => expect(state.status).toBe('completed'));

    const part = state.messages[2].parts?.[0];
    expect(part?.functionResponse?.response).toMatchObject({
      error: expect.stringContaining('image read failed'),
    });
    const provenance = getToolOutputProvenance(part!);
    expect(provenance).toBeDefined();
    expect(provenance?.rawSize).toBeUndefined();
    expect(provenance?.truncated).toBeUndefined();

    await abortSpeculation(state);
  });

  it('hard-caps an aggregate speculative tool response', async () => {
    const execute = vi.fn().mockImplementation(async () => ({
      llmContent: `Tool output was too large and has been truncated${'x'.repeat(7000)}`,
      returnDisplay: 'full display',
      persistedOutputFiles: [],
    }));
    const toolRegistry = {
      ensureTool: vi.fn().mockResolvedValue({
        build: vi.fn().mockReturnValue({ execute }),
      }),
    };
    const config = {
      getApprovalMode: vi.fn().mockReturnValue(ApprovalMode.DEFAULT),
      getCwd: vi.fn().mockReturnValue(process.cwd()),
      getFastModel: vi.fn().mockReturnValue(undefined),
      getSessionId: vi.fn().mockReturnValue('spec-session'),
      getToolRegistry: vi.fn().mockReturnValue(toolRegistry),
      getToolOutputBatchBudget: vi.fn().mockReturnValue(10_000),
      isUnifiedAgentLoopEnabled: vi.fn().mockReturnValue(true),
    } as unknown as Config;

    forkedAgentMocks.runForkedAgent.mockResolvedValue({
      jsonResult: { suggestion: '' },
    });
    forkedAgentMocks.sendMessageStream.mockImplementation(async function* () {
      if (forkedAgentMocks.sendMessageStream.mock.calls.length === 1) {
        yield responseChunk(
          ['one', 'two'].map((id) => ({
            functionCall: {
              id,
              name: 'read_file',
              args: { path: `${id}.ts` },
            },
          })),
        );
      }
    });

    const state = await startSpeculation(config, 'read files');
    await vi.waitFor(() => expect(state.status).toBe('completed'));

    const parts = state.messages[2].parts ?? [];
    const total = parts.reduce((sum, part) => {
      const output = part.functionResponse?.response?.['output'];
      return sum + (typeof output === 'string' ? output.length : 0);
    }, 0);
    expect(total).toBeLessThanOrEqual(10_000);
    expect(parts.map((part) => part.functionResponse?.id)).toEqual([
      'one',
      'two',
    ]);

    await abortSpeculation(state);
  });

  it('strips speculative tool images without a vision side query', async () => {
    const execute = vi.fn().mockResolvedValue({
      llmContent: {
        inlineData: { mimeType: 'image/png', data: 'aW1hZ2U=' },
      },
      returnDisplay: 'captured screen',
    });
    const toolRegistry = {
      ensureTool: vi.fn().mockResolvedValue({
        build: vi.fn().mockReturnValue({ execute }),
      }),
    };
    const config = {
      getApprovalMode: vi.fn().mockReturnValue(ApprovalMode.DEFAULT),
      getCwd: vi.fn().mockReturnValue(process.cwd()),
      getFastModel: vi.fn().mockReturnValue(undefined),
      getSessionId: vi.fn().mockReturnValue('spec-session'),
      getToolRegistry: vi.fn().mockReturnValue(toolRegistry),
      isUnifiedAgentLoopEnabled: vi.fn().mockReturnValue(true),
    } as unknown as Config;
    forkedAgentMocks.runForkedAgent.mockResolvedValue({
      jsonResult: { suggestion: '' },
    });
    forkedAgentMocks.sendMessageStream.mockImplementation(async function* () {
      if (forkedAgentMocks.sendMessageStream.mock.calls.length === 1) {
        yield responseChunk([
          fnCall('read_file', { path: 'image.png' }, 'call-image'),
        ]);
      }
    });

    const state = await startSpeculation(config, 'inspect image.png');
    await vi.waitFor(() => expect(state.status).toBe('completed'));

    const speculativeResponse = state.messages[2].parts?.[0].functionResponse;
    expect(speculativeResponse?.response?.['output']).toMatch(
      /omitted during speculative execution/i,
    );
    expect(speculativeResponse).not.toHaveProperty('parts');

    await abortSpeculation(state);
  });

  it('does not generate a pipelined suggestion when its scoped lookup returns null', async () => {
    const config = {
      getApprovalMode: vi.fn().mockReturnValue(ApprovalMode.DEFAULT),
      getCwd: vi.fn().mockReturnValue(process.cwd()),
      getFastModel: vi.fn().mockReturnValue(undefined),
      getSessionId: vi.fn().mockReturnValue('spec-session'),
      isUnifiedAgentLoopEnabled: vi.fn().mockReturnValue(true),
    } as unknown as Config;
    forkedAgentMocks.getCacheSafeParams
      .mockReturnValueOnce({
        generationConfig: {},
        history: [],
        model: 'qwen-fast',
        version: 1,
      })
      .mockReturnValueOnce(null);
    forkedAgentMocks.sendMessageStream.mockImplementation(async function* () {
      yield responseChunk([{ text: 'done' }]);
    });

    const state = await startSpeculation(config, 'do something');
    await vi.waitFor(() => expect(state.status).toBe('completed'));
    await vi.waitFor(() =>
      expect(forkedAgentMocks.getCacheSafeParams).toHaveBeenCalledTimes(2),
    );

    expect(forkedAgentMocks.runForkedAgent).not.toHaveBeenCalled();
    expect(state.pipelinedSuggestion).toBeUndefined();

    await abortSpeculation(state);
  });
});

describe.each([
  {
    scenario: 'same model (undefined)',
    fastModel: undefined,
    expectedPreserveTools: true,
  },
  {
    scenario: 'different model',
    fastModel: 'different-fast-model',
    expectedPreserveTools: false,
  },
])(
  'generatePipelinedSuggestion preserveTools — $scenario',
  ({ fastModel, expectedPreserveTools }) => {
    it(`passes preserveTools: ${String(expectedPreserveTools)} to runForkedAgent`, async () => {
      const config = {
        getApprovalMode: vi.fn().mockReturnValue(ApprovalMode.DEFAULT),
        getCwd: vi.fn().mockReturnValue(process.cwd()),
        getFastModel: vi.fn().mockReturnValue(fastModel),
        getSessionId: vi.fn().mockReturnValue('spec-session'),
        getToolRegistry: vi.fn().mockReturnValue({
          ensureTool: vi.fn().mockResolvedValue({
            build: vi.fn().mockReturnValue({
              execute: vi.fn().mockResolvedValue({
                llmContent: '',
                returnDisplay: '',
              }),
            }),
          }),
        }),
        isUnifiedAgentLoopEnabled: vi.fn().mockReturnValue(true),
      } as unknown as Config;

      forkedAgentMocks.runForkedAgent.mockResolvedValue({
        jsonResult: { suggestion: 'next step' },
      });

      forkedAgentMocks.sendMessageStream.mockImplementation(async function* () {
        yield responseChunk([{ text: 'done' }]);
      });

      const state = await startSpeculation(config, 'do something');
      await vi.waitFor(() => {
        expect(state.status).toBe('completed');
      });

      expect(forkedAgentMocks.runForkedAgent).toHaveBeenCalledWith(
        expect.objectContaining({ preserveTools: expectedPreserveTools }),
      );

      await abortSpeculation(state);
    });
  },
);

describe('ensureToolResultPairing', () => {
  it('returns empty array unchanged', () => {
    expect(ensureToolResultPairing([])).toEqual([]);
  });

  it('preserves complete messages (no function calls)', () => {
    const messages: Content[] = [
      { role: 'user', parts: [{ text: 'hello' }] },
      { role: 'model', parts: [{ text: 'hi there' }] },
    ];
    const result = ensureToolResultPairing(messages);
    expect(result).toEqual(messages);
  });

  it('preserves paired functionCall + functionResponse', () => {
    const messages: Content[] = [
      { role: 'user', parts: [{ text: 'edit file' }] },
      content(
        'model',
        { text: 'editing...' },
        fnCall('edit', { file: 'a.ts' }),
      ),
      content('user', fnResponse('edit', { output: 'done' })),
      { role: 'model', parts: [{ text: 'file edited' }] },
    ];
    const result = ensureToolResultPairing(messages);
    expect(result).toEqual(messages);
  });

  it('strips unpaired functionCalls from last model message (keeps text)', () => {
    const messages: Content[] = [
      { role: 'user', parts: [{ text: 'do something' }] },
      content('model', { text: 'I will edit the file' }, fnCall('edit', {})),
      // No functionResponse follows — boundary truncation
    ];
    const result = ensureToolResultPairing(messages);
    expect(result).toHaveLength(2);
    expect(result[1].parts).toEqual([{ text: 'I will edit the file' }]);
  });

  it('removes last model message entirely if only functionCalls', () => {
    const messages: Content[] = [
      { role: 'user', parts: [{ text: 'do something' }] },
      content('model', fnCall('edit', {}), fnCall('shell', {})),
    ];
    const result = ensureToolResultPairing(messages);
    expect(result).toHaveLength(1);
    expect(result[0].role).toBe('user');
  });

  it('does not modify messages when last message is user role', () => {
    const messages: Content[] = [
      { role: 'user', parts: [{ text: 'hello' }] },
      { role: 'model', parts: [{ text: 'response' }] },
      content('user', fnResponse('tool', { output: 'result' })),
    ];
    const result = ensureToolResultPairing(messages);
    expect(result).toEqual(messages);
  });

  it('handles model message with no parts', () => {
    const messages: Content[] = [
      { role: 'user', parts: [{ text: 'hello' }] },
      { role: 'model', parts: [] },
    ];
    const result = ensureToolResultPairing(messages);
    expect(result).toEqual(messages);
  });
});

describe('acceptSpeculation', () => {
  it('marks the replayed messages as already injected', async () => {
    const messages: Content[] = [
      content('model', fnCall('read_file', {}, 'call-1')),
      content('user', fnResponse('read_file', { output: 'x' }, 'call-1')),
      modelText('done'),
    ];
    const state = {
      id: 'spec-1',
      status: 'running',
      suggestion: '',
      overlayFs: null,
      abortController: null,
      messages,
      startTime: Date.now(),
      toolUseCount: 1,
    } as SpeculationState;
    const addHistory = vi.fn<(entry: Content) => Promise<void>>(async () => {});
    const markToolResultsInjected =
      vi.fn<(entries: readonly Content[]) => void>();

    const result = await acceptSpeculation(state, {
      addHistory,
      markToolResultsInjected,
    } as unknown as LlmClient);

    expect(result.messages).toEqual(messages);
    expect(addHistory.mock.calls.map(([entry]) => entry)).toEqual(messages);
    // The forked chat already reported these results, so the main chat must
    // not emit their injection events a second time.
    expect(markToolResultsInjected).toHaveBeenCalledWith(result.messages);
  });
});

describe('speculation model round on the shared agent loop', () => {
  // Each scenario is the model's rounds as chunk parts; the mock exposes them
  // as a real response does (functionCalls derived from the parts).
  async function runScenario(rounds: Array<{ parts: Part[] }>) {
    forkedAgentMocks.sendMessageStream.mockReset();
    forkedAgentMocks.runForkedAgent.mockResolvedValue({
      jsonResult: { suggestion: '' },
    });
    const execute = vi.fn().mockResolvedValue({
      llmContent: 'file contents',
      returnDisplay: 'file contents',
    });
    const toolRegistry = {
      isPermissionDeferred: vi.fn().mockReturnValue(false),
      ensureTool: vi.fn().mockResolvedValue({
        build: vi.fn().mockReturnValue({
          params: { path: 'a.ts' },
          execute,
        }),
      }),
    };
    const config = {
      getApprovalMode: vi.fn().mockReturnValue(ApprovalMode.DEFAULT),
      getCwd: vi.fn().mockReturnValue(process.cwd()),
      getFastModel: vi.fn().mockReturnValue(undefined),
      getSessionId: vi.fn().mockReturnValue('spec-session'),
      getTargetDir: vi.fn().mockReturnValue('/spec/cwd'),
      getToolRegistry: vi.fn().mockReturnValue(toolRegistry),
    } as unknown as Config;
    forkedAgentMocks.sendMessageStream.mockImplementation(async function* () {
      const round = forkedAgentMocks.sendMessageStream.mock.calls.length;
      const chunk = rounds[round - 1];
      if (!chunk) return;
      yield responseChunk(chunk.parts);
    });

    const state = await startSpeculation(config, 'read a.ts');
    await vi.waitFor(() => expect(state.status).toBe('completed'));
    const snapshot = {
      messages: state.messages,
      status: state.status,
      toolUseCount: state.toolUseCount,
      executeCalls: execute.mock.calls.length,
    };
    await abortSpeculation(state);
    return snapshot;
  }

  const call = (id: string) => ({
    parts: [fnCall('read_file', { path: 'a.ts' }, id)],
  });
  const text = (value: string) => ({ parts: [{ text: value }] });
  const summary = (messages: Content[]) =>
    messages.map((m) => [
      m.role,
      ...(m.parts ?? []).map((p) =>
        p.functionCall
          ? `call ${p.functionCall.name} ${p.functionCall.id} ${JSON.stringify(p.functionCall.args)}`
          : p.functionResponse
            ? `response ${p.functionResponse.name} ${p.functionResponse.id}`
            : `text ${p.text}`,
      ),
    ]);

  it.each([
    {
      name: 'text-only completion',
      rounds: [text('done')],
      expectedExecuteCalls: 0,
      expectedMessages: [
        ['user', 'text read a.ts'],
        ['model', 'text done'],
      ],
    },
    {
      name: 'one tool call then completion',
      rounds: [call('call-parity'), text('done')],
      expectedExecuteCalls: 1,
      expectedMessages: [
        ['user', 'text read a.ts'],
        ['model', 'call read_file call-parity {"path":"a.ts"}'],
        ['user', 'response read_file call-parity'],
        ['model', 'text done'],
      ],
    },
    {
      name: 'two tool calls keep their order',
      rounds: [
        {
          parts: [
            fnCall('read_file', { path: 'a.ts' }, 'call-1'),
            fnCall('read_file', { path: 'b.ts' }, 'call-2'),
          ],
        },
        text('done'),
      ],
      expectedExecuteCalls: 2,
      expectedMessages: [
        ['user', 'text read a.ts'],
        [
          'model',
          'call read_file call-1 {"path":"a.ts"}',
          'call read_file call-2 {"path":"b.ts"}',
        ],
        ['user', 'response read_file call-1', 'response read_file call-2'],
        ['model', 'text done'],
      ],
    },
    {
      name: 'a thought part is dropped',
      rounds: [
        { parts: [{ text: 'reasoning', thought: true }, { text: 'done' }] },
      ],
      expectedExecuteCalls: 0,
      expectedMessages: [
        ['user', 'text read a.ts'],
        ['model', 'text done'],
      ],
    },
  ])(
    'runs the round on the shared loop: $name',
    async ({ rounds, expectedExecuteCalls, expectedMessages }) => {
      const spy = vi.spyOn(agentLoop, 'runModelRound');
      try {
        const run = await runScenario(rounds);
        expect(spy).toHaveBeenCalledTimes(rounds.length);
        expect(run.status).toBe('completed');
        expect(run.executeCalls).toBe(expectedExecuteCalls);
        expect(run.toolUseCount).toBe(expectedExecuteCalls);
        expect(summary(run.messages)).toEqual(expectedMessages);
      } finally {
        spy.mockRestore();
      }
    },
  );
});

describe('speculation partial-batch boundary hand-back', () => {
  // A batch that bails mid-way keeps the executed responses and strips the
  // unexecuted calls from the model message by order, not by name (the
  // coverage item #17324 names).
  type Scenario = {
    parts: Part[];
    isPermissionDeferred?: (name: string) => boolean;
    guard?: ToolInvocationGuard;
  };

  async function runPartialBatch(scenario: Scenario) {
    forkedAgentMocks.sendMessageStream.mockReset();
    forkedAgentMocks.runForkedAgent.mockResolvedValue({
      jsonResult: { suggestion: '' },
    });
    const execute = vi.fn().mockResolvedValue({
      llmContent: 'file contents',
      returnDisplay: 'file contents',
    });
    const toolRegistry = {
      isPermissionDeferred: vi.fn(
        scenario.isPermissionDeferred ?? (() => false),
      ),
      ensureTool: vi.fn().mockResolvedValue({
        build: vi.fn().mockReturnValue({ params: { path: 'a.ts' }, execute }),
      }),
    };
    const config = {
      getApprovalMode: vi.fn().mockReturnValue(ApprovalMode.DEFAULT),
      getCwd: vi.fn().mockReturnValue(process.cwd()),
      getFastModel: vi.fn().mockReturnValue(undefined),
      getSessionId: vi.fn().mockReturnValue('spec-session'),
      getTargetDir: vi.fn().mockReturnValue('/spec/cwd'),
      getToolRegistry: vi.fn().mockReturnValue(toolRegistry),
      getToolInvocationGuard: vi.fn().mockReturnValue(scenario.guard),
    } as unknown as Config;
    forkedAgentMocks.sendMessageStream.mockImplementation(async function* () {
      if (forkedAgentMocks.sendMessageStream.mock.calls.length === 1) {
        yield responseChunk(scenario.parts);
      }
    });

    const state = await startSpeculation(config, 'read a.ts');
    await vi.waitFor(() => expect(state.status).toBe('boundary'));
    const snapshot = {
      messages: state.messages,
      boundaryDetail: state.boundary?.detail,
      executeCalls: execute.mock.calls.length,
    };
    await abortSpeculation(state);
    return snapshot;
  }

  function expectPartialHandBack(
    snapshot: Awaited<ReturnType<typeof runPartialBatch>>,
    kept: { callId: string; text?: string },
  ) {
    expect(snapshot.boundaryDetail).toBe('speculation_boundary');
    expect(snapshot.executeCalls).toBe(1);
    expect(snapshot.messages).toHaveLength(3);
    const modelMessage = snapshot.messages[1];
    expect(modelMessage.role).toBe('model');
    const keptCalls = (modelMessage.parts ?? []).filter((p) => p.functionCall);
    expect(keptCalls).toHaveLength(1);
    expect(keptCalls[0].functionCall?.id).toBe(kept.callId);
    expect(keptCalls[0].functionCall?.args).toEqual({ path: 'a.ts' });
    const keptTexts = (modelMessage.parts ?? [])
      .filter((p) => p.text !== undefined)
      .map((p) => p.text);
    expect(keptTexts).toEqual(kept.text === undefined ? [] : [kept.text]);
    const resultMessage = snapshot.messages[2];
    expect(resultMessage.role).toBe('user');
    expect(resultMessage.parts).toHaveLength(1);
    expect(resultMessage.parts?.[0].functionResponse).toMatchObject({
      id: kept.callId,
      name: 'read_file',
    });
  }

  const scenarios: Array<{
    name: string;
    make: () => Scenario;
    kept: { callId: string; text?: string };
  }> = [
    {
      name: 'a permission-deferred second call bails after the first executes',
      make: () => ({
        parts: [
          { text: 'Reading both files.' },
          fnCall('read_file', { path: 'a.ts' }, 'call-kept'),
          fnCall('write_file', { path: 'b.ts' }, 'call-stripped'),
        ],
        isPermissionDeferred: (name) => name === 'write_file',
      }),
      kept: { callId: 'call-kept', text: 'Reading both files.' },
    },
    {
      name: 'a guard denial on the second same-named call keeps the first by order',
      make: () => ({
        parts: [
          fnCall('read_file', { path: 'a.ts' }, 'call-dup-1'),
          fnCall('read_file', { path: 'b.ts' }, 'call-dup-2'),
        ],
        guard: vi
          .fn<ToolInvocationGuard>()
          .mockResolvedValueOnce({ allowed: true })
          .mockResolvedValue({
            allowed: false,
            reason: 'host policy denied',
          }),
      }),
      kept: { callId: 'call-dup-1' },
    },
  ];

  it.each(scenarios)(
    'hands back the partial batch: $name',
    async ({ make, kept }) => {
      expectPartialHandBack(await runPartialBatch(make()), kept);
    },
  );
});

describe('speculation shared-round event semantics', () => {
  const chunk = responseChunk;

  async function runEventRound(
    events: Array<Record<string, unknown>>,
    throws?: Error,
  ) {
    forkedAgentMocks.sendMessageStream.mockReset();
    forkedAgentMocks.runForkedAgent.mockResolvedValue({
      jsonResult: { suggestion: '' },
    });
    const execute = vi.fn().mockResolvedValue({
      llmContent: 'file contents',
      returnDisplay: 'file contents',
    });
    const toolRegistry = {
      isPermissionDeferred: vi.fn().mockReturnValue(false),
      ensureTool: vi.fn().mockResolvedValue({
        build: vi.fn().mockReturnValue({ params: { path: 'a.ts' }, execute }),
      }),
    };
    const config = {
      getApprovalMode: vi.fn().mockReturnValue(ApprovalMode.DEFAULT),
      getCwd: vi.fn().mockReturnValue(process.cwd()),
      getFastModel: vi.fn().mockReturnValue(undefined),
      getSessionId: vi.fn().mockReturnValue('spec-session'),
      getTargetDir: vi.fn().mockReturnValue('/spec/cwd'),
      getToolRegistry: vi.fn().mockReturnValue(toolRegistry),
    } as unknown as Config;
    forkedAgentMocks.sendMessageStream.mockImplementation(async function* () {
      if (forkedAgentMocks.sendMessageStream.mock.calls.length !== 1) return;
      if (throws) throw throws;
      for (const event of events) yield event;
    });

    const cleanupSpy = vi.spyOn(OverlayFs.prototype, 'cleanup');
    const state = await startSpeculation(config, 'read a.ts');
    await vi.waitFor(() =>
      expect(['completed', 'aborted', 'boundary']).toContain(state.status),
    );
    const snapshot = {
      messages: state.messages,
      status: state.status,
      toolUseCount: state.toolUseCount,
      requests: forkedAgentMocks.sendMessageStream.mock.calls.map((call) => ({
        message: call[1]?.message as Part[] | undefined,
        abortSignal: call[1]?.config?.abortSignal as AbortSignal | undefined,
        promptId: call[2] as string | undefined,
      })),
      stateSignal: state.abortController?.signal,
      // Captured before abortSpeculation, which cleans up unconditionally.
      overlayCleanups: cleanupSpy.mock.calls.length,
    };
    cleanupSpy.mockRestore();
    await abortSpeculation(state);
    return snapshot;
  }

  const modelTexts = (messages: Content[]) =>
    (messages.find((m) => m.role === 'model')?.parts ?? [])
      .filter((p) => p.text !== undefined)
      .map((p) => p.text);

  it('a continuation retry keeps the text it appends to', async () => {
    const run = await runEventRound([
      chunk([{ text: 'The answer is ' }]),
      { type: 'retry', isContinuation: true },
      chunk([{ text: '42.' }]),
    ]);
    expect(run.status).toBe('completed');
    expect(modelTexts(run.messages)).toEqual(['The answer is ', '42.']);
  });

  const restarts = [
    { name: 'a fresh retry', event: { type: 'retry', isContinuation: false } },
    { name: 'an un-flagged retry', event: { type: 'retry' } },
    {
      name: 'a model fallback',
      event: {
        type: 'model_fallback',
        info: {
          fromModel: 'm1',
          toModel: 'm2',
          statusCode: 429,
          fallbackIndex: 1,
        },
      },
    },
  ];

  it.each(restarts)('$name drops the abandoned text', async ({ event }) => {
    const run = await runEventRound([
      chunk([{ text: 'abandoned' }]),
      event,
      chunk([{ text: 'kept' }]),
    ]);
    expect(run.status).toBe('completed');
    expect(modelTexts(run.messages)).toEqual(['kept']);
  });

  it('a failed request aborts and cleans the overlay', async () => {
    const run = await runEventRound([], new Error('429 quota exhausted'));
    expect(run.status).toBe('aborted');
    // The catch's cleanup ran before abortSpeculation's unconditional one.
    expect(run.overlayCleanups).toBeGreaterThanOrEqual(1);
  });

  it('a name-less function call is dropped, not sent to the gate', async () => {
    const run = await runEventRound([
      chunk([{ functionCall: { args: { path: 'a.ts' } } }]),
    ]);
    expect(run.status).toBe('completed');
    expect(run.toolUseCount).toBe(0);
  });

  const modelCalls = (messages: Content[]) =>
    (messages.find((m) => m.role === 'model')?.parts ?? [])
      .filter((p) => p.functionCall)
      .map((p) => p.functionCall!);
  const responseIds = (messages: Content[]) =>
    messages
      .filter((m) => m.role === 'user')
      .flatMap((m) => m.parts ?? [])
      .filter((p) => p.functionResponse)
      .map((p) => p.functionResponse!.id);

  it('the rounds send the suggestion then the tool results, under the speculation prompt id', async () => {
    const run = await runEventRound([
      chunk([fnCall('read_file', { path: 'a.ts' }, 'call-req')]),
    ]);
    expect(run.requests.length).toBeGreaterThanOrEqual(2);
    expect(run.requests[0].promptId).toBe('speculation');
    expect(run.requests[1].promptId).toBe('speculation');
    // Round 1 carries the suggestion's parts.
    expect(run.requests[0].message?.some((p) => p.text === 'read a.ts')).toBe(
      true,
    );
    // Round 2 carries the call's functionResponse, not the original prompt.
    expect(run.requests[1].message?.some((p) => p.functionResponse)).toBe(true);
    expect(run.requests[1].message?.some((p) => p.text === 'read a.ts')).toBe(
      false,
    );
  });

  it('the round sends the run abort signal in the request', async () => {
    const run = await runEventRound([chunk([{ text: 'done' }])]);
    expect(run.requests[0].abortSignal).toBe(run.stateSignal);
    // abortSpeculation ran, so the very signal the request carries is aborted.
    expect(run.requests[0].abortSignal?.aborted).toBe(true);
  });

  it('an id-less named call gains a generated id that its response carries', async () => {
    const run = await runEventRound([
      chunk([{ functionCall: { name: 'read_file', args: { path: 'a.ts' } } }]),
    ]);
    expect(run.status).toBe('completed');
    const calls = modelCalls(run.messages);
    expect(calls).toHaveLength(1);
    expect(calls[0].id).toBeTruthy();
    expect(responseIds(run.messages)).toEqual([calls[0].id]);
  });

  it('a chunk with two text parts becomes one text part', async () => {
    const run = await runEventRound([chunk([{ text: 'a' }, { text: 'b' }])]);
    expect(run.status).toBe('completed');
    expect(modelTexts(run.messages)).toEqual(['ab']);
  });

  it('a thought part never reaches the model message', async () => {
    const run = await runEventRound([
      chunk([{ text: 'reasoning', thought: true }, { text: 'done' }]),
    ]);
    expect(run.status).toBe('completed');
    expect(modelTexts(run.messages)).toEqual(['done']);
  });

  it.each(restarts)(
    '$name drops an abandoned call, not only text',
    async ({ event }) => {
      const run = await runEventRound([
        chunk([fnCall('read_file', { path: 'a.ts' }, 'call-abandoned')]),
        event,
        chunk([fnCall('read_file', { path: 'b.ts' }, 'call-kept')]),
      ]);
      expect(run.status).toBe('completed');
      expect(modelCalls(run.messages).map((c) => c.id)).toEqual(['call-kept']);
      expect(run.toolUseCount).toBe(1);
      expect(responseIds(run.messages)).toEqual(['call-kept']);
    },
  );
});
