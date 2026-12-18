import { describe, expect, it } from 'vitest';
import type { DaemonUserShellTranscriptBlock } from '@qwen-code/sdk/daemon';
import { transcriptBlocksToDaemonMessages } from './transcriptToMessages.js';

function shellBlock(
  overrides: Partial<DaemonUserShellTranscriptBlock> = {},
): DaemonUserShellTranscriptBlock {
  return {
    id: 'sh1',
    kind: 'user_shell',
    text: 'output\n',
    command: 'ls',
    cwd: '/workspace/repo',
    clientReceivedAt: 10,
    createdAt: 10,
    updatedAt: 10,
    ...overrides,
  };
}

describe('transcriptToMessages user_shell projection', () => {
  it('keeps legacy status-less blocks compatible', () => {
    const [message] = transcriptBlocksToDaemonMessages([shellBlock()]);
    expect(message).toMatchObject({
      id: 'sh1',
      role: 'user_shell',
      command: 'ls',
      output: 'output\n',
      cwd: '/workspace/repo',
    });
    expect(message).not.toHaveProperty('status');
    expect(message).not.toHaveProperty('exitCode');
    expect(message).not.toHaveProperty('durationMs');
  });

  it('passes structured shell state through to the message card', () => {
    const [message] = transcriptBlocksToDaemonMessages([
      shellBlock({
        status: 'failed',
        exitCode: 7,
        signal: 9,
        aborted: false,
        timedOut: false,
        truncated: true,
        error: 'spawn failed',
        originatorClientId: 'client-a',
        executionId: 'shell-exec-1',
        startedAt: 1000,
        completedAt: 1500,
        durationMs: 500,
      }),
    ]);
    expect(message).toMatchObject({
      role: 'user_shell',
      status: 'failed',
      exitCode: 7,
      signal: 9,
      aborted: false,
      timedOut: false,
      truncated: true,
      error: 'spawn failed',
      originatorClientId: 'client-a',
      executionId: 'shell-exec-1',
      durationMs: 500,
      cwd: '/workspace/repo',
    });
  });

  it('keeps zero-output blocks as one structured card without a status row', () => {
    const messages = transcriptBlocksToDaemonMessages([
      shellBlock({
        command: 'touch foo',
        text: '',
        status: 'completed',
        exitCode: 0,
      }),
    ]);
    expect(messages).toHaveLength(1);
    expect(messages[0]).toMatchObject({
      role: 'user_shell',
      command: 'touch foo',
      output: '',
      status: 'completed',
      exitCode: 0,
    });
  });
});
