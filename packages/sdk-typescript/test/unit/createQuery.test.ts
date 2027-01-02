/**
 * Unit tests for query() option mapping
 */

import { describe, expect, it, vi, beforeEach } from 'vitest';
import type { SDKUserMessage } from '../../src/types/protocol.js';
import type { QueryOptions } from '../../src/query/createQuery.js';

const mockProcessTransport = vi.fn();
const mockQuery = vi.fn();
const mockPrepareSpawnInfo = vi.fn();

vi.mock('../../src/transport/ProcessTransport.js', () => ({
  ProcessTransport: mockProcessTransport,
}));

vi.mock('../../src/query/Query.js', () => ({
  Query: mockQuery,
}));

vi.mock('../../src/utils/cliPath.js', () => ({
  prepareSpawnInfo: mockPrepareSpawnInfo,
}));

describe('query()', () => {
  beforeEach(() => {
    vi.clearAllMocks();

    mockPrepareSpawnInfo.mockReturnValue(undefined);
    mockProcessTransport.mockImplementation(() => ({
      write: vi.fn(),
      readMessages: vi.fn(),
      close: vi.fn(),
      waitForExit: vi.fn(),
      endInput: vi.fn(),
      exitError: null,
    }));
    mockQuery.mockImplementation(() => ({
      initialized: Promise.resolve(),
      getSessionId: () => 'test-session-id',
      streamInput: vi.fn().mockResolvedValue(undefined),
    }));
  });

  it('maps string systemPrompt to TransportOptions.systemPrompt', async () => {
    const { query } = await import('../../src/query/createQuery.js');

    query({
      prompt: 'hello',
      options: {
        systemPrompt: 'You are a strict reviewer.',
      } satisfies QueryOptions,
    });

    expect(mockProcessTransport).toHaveBeenCalledWith(
      expect.objectContaining({
        systemPrompt: 'You are a strict reviewer.',
      }),
    );
  });

  it('maps preset systemPrompt append to TransportOptions.appendSystemPrompt', async () => {
    const { query } = await import('../../src/query/createQuery.js');

    query({
      prompt: 'hello',
      options: {
        systemPrompt: {
          type: 'preset',
          preset: 'qwen_code',
          append: 'Be terse.',
        },
      } satisfies QueryOptions,
    });

    const transportOptions = mockProcessTransport.mock.calls[0]?.[0];

    expect(transportOptions.appendSystemPrompt).toBe('Be terse.');
    expect(transportOptions.systemPrompt).toBeUndefined();
  });

  it('rejects non-qwen preset names at runtime validation', async () => {
    const { query } = await import('../../src/query/createQuery.js');

    expect(() =>
      query({
        prompt: 'hello',
        options: {
          systemPrompt: {
            type: 'preset',
            preset: 'claude_code',
            append: 'Be terse.',
          } as never,
        } satisfies QueryOptions,
      }),
    ).toThrow(/systemPrompt/);
    expect(mockProcessTransport).not.toHaveBeenCalled();
  });

  it('passes new option fields through to TransportOptions', async () => {
    const { query } = await import('../../src/query/createQuery.js');

    query({
      prompt: 'hello',
      options: {
        forkSession: true,
        resume: '123e4567-e89b-12d3-a456-426614174000',
        maxToolCalls: 10,
        maxSubagentDepth: 3,
        includeDirectories: ['/tmp/a', '/tmp/b'],
        extraArgs: ['--verbose'],
        extensions: ['ext1'],
        allowedMcpServerNames: ['server1'],
        fallbackModel: ['model-a', 'model-b'],
        proxy: 'http://localhost:8080',
        sandbox: true,
        safeMode: true,
        insecure: false,
        worktree: false,
        disabledSlashCommands: ['cmd1'],
      } satisfies QueryOptions,
    });

    const transportOptions = mockProcessTransport.mock.calls[0]?.[0];

    expect(transportOptions.forkSession).toBe(true);
    expect(transportOptions.maxToolCalls).toBe(10);
    expect(transportOptions.maxSubagentDepth).toBe(3);
    expect(transportOptions.includeDirectories).toEqual(['/tmp/a', '/tmp/b']);
    expect(transportOptions.extraArgs).toEqual(['--verbose']);
    expect(transportOptions.extensions).toEqual(['ext1']);
    expect(transportOptions.allowedMcpServerNames).toEqual(['server1']);
    expect(transportOptions.fallbackModel).toEqual(['model-a', 'model-b']);
    expect(transportOptions.proxy).toBe('http://localhost:8080');
    expect(transportOptions.sandbox).toBe(true);
    expect(transportOptions.safeMode).toBe(true);
    expect(transportOptions.insecure).toBe(false);
    expect(transportOptions.worktree).toBe(false);
    expect(transportOptions.disabledSlashCommands).toEqual(['cmd1']);
    expect(transportOptions.sessionId).not.toBe(
      '123e4567-e89b-12d3-a456-426614174000',
    );
    expect(transportOptions.sessionId).toMatch(/^[0-9a-f]{8}-/);
  });

  it('sends the single-turn prompt with the initialized fork ID', async () => {
    const { query } = await import('../../src/query/createQuery.js');
    const write = vi.fn();
    mockProcessTransport.mockReturnValueOnce({ write });
    const forkId = '234e5678-e89b-42d3-a456-426614174001';
    let sessionId = 'provisional';
    const initialized = Promise.resolve().then(() => {
      sessionId = forkId;
    });
    mockQuery.mockReturnValueOnce({
      initialized,
      getSessionId: () => sessionId,
      async streamInput(messages: AsyncIterable<SDKUserMessage>) {
        await initialized;
        for await (const message of messages) write(JSON.stringify(message));
      },
    });

    const q = query({
      prompt: 'hello',
      options: {
        forkSession: true,
        resume: '123e4567-e89b-12d3-a456-426614174000',
      },
    });

    await q.initialized;
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(write).toHaveBeenCalledTimes(1);
    expect(JSON.parse(write.mock.calls[0][0])).toMatchObject({
      type: 'user',
      session_id: forkId,
      message: { role: 'user', content: 'hello' },
    });
  });

  it('uses explicit sessionId when forkSession is true', async () => {
    const { query } = await import('../../src/query/createQuery.js');

    query({
      prompt: 'hello',
      options: {
        forkSession: true,
        resume: '123e4567-e89b-12d3-a456-426614174000',
        sessionId: '234e5678-e89b-12d3-a456-426614174001',
      } satisfies QueryOptions,
    });

    const transportOptions = mockProcessTransport.mock.calls[0]?.[0];
    expect(transportOptions.sessionId).toBe(
      '234e5678-e89b-12d3-a456-426614174001',
    );
    expect(transportOptions.sessionId).not.toBe(
      '123e4567-e89b-12d3-a456-426614174000',
    );
  });
});
