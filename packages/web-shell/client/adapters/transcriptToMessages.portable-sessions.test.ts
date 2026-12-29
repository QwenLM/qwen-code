import { describe, expect, it } from 'vitest';
import type { DaemonToolTranscriptBlock } from '@qwen-code/sdk/daemon';
import { attachTurnOutputs } from '../components/artifacts/attach-turn-outputs.js';
import { mergeCompactToolGroups } from '../components/messages/compactToolGroups.js';
import { groupParallelAgents } from './parallelAgentGrouping.js';
import { transcriptBlocksToDaemonMessages } from './transcriptToMessages.js';

const time = { createdAt: 1, updatedAt: 1, clientReceivedAt: 1 };
const omitted = { title: 'report.md', artifactId: 'one', reason: 'excluded' };
const tool: DaemonToolTranscriptBlock = {
  ...time,
  id: 'write',
  kind: 'tool',
  toolCallId: 'tool-1',
  title: 'Write report',
  toolName: 'write_file',
  status: 'completed',
  preview: { kind: 'generic' },
  rawOutput: { _portableArtifacts: [omitted] },
};

describe('imported session files', () => {
  it('shows skipped imported files in their original turns without registering them', () => {
    const changed = {
      title: 'chart.svg',
      artifactId: 'two',
      reason: 'changed',
    };
    const meta = ({ title, artifactId, reason }: typeof omitted) => ({
      sessionArtifacts: [
        {
          title,
          kind: 'file',
          storage: 'workspace',
          metadata: { portableStatus: reason, artifactId },
        },
      ],
    });
    const messages = transcriptBlocksToDaemonMessages([
      { kind: 'user', id: 'q1', text: 'Report', ...time, meta: meta(omitted) },
      tool,
      { kind: 'user', id: 'q2', text: 'Export', ...time },
      {
        kind: 'assistant',
        id: 'answer',
        text: 'Done',
        ...time,
        meta: {
          source: 'slash_command',
          ...meta(changed),
        },
      },
      {
        kind: 'user',
        id: 'q3',
        text: 'Report without tool call',
        ...time,
        meta: meta(omitted),
      },
    ]);
    const outputs = attachTurnOutputs(
      groupParallelAgents(messages),
      false,
    ).filter((item) => item.type === 'turn_outputs');
    expect(outputs).toMatchObject([
      { turnId: 'q1', artifacts: [], omittedArtifacts: [omitted] },
      { turnId: 'q2', artifacts: [], omittedArtifacts: [changed] },
      { turnId: 'q3', artifacts: [], omittedArtifacts: [omitted] },
    ]);
  });

  it('keeps a tool-only omission marker when compact view folds a preceding thought', () => {
    const messages = transcriptBlocksToDaemonMessages([
      { kind: 'user', id: 'q1', text: 'Write a report', ...time },
      { kind: 'thought', id: 'th1', text: 'Save the report', ...time },
      tool,
    ]);
    const compact = mergeCompactToolGroups(messages, null);
    expect(compact).toMatchObject([
      { role: 'user' },
      { role: 'tool_group', thoughts: [{ id: 'th1' }] },
    ]);
    const outputs = attachTurnOutputs(
      groupParallelAgents(compact),
      false,
    ).filter((item) => item.type === 'turn_outputs');
    expect(outputs).toMatchObject([
      { turnId: 'q1', artifacts: [], omittedArtifacts: [omitted] },
    ]);
  });
});
