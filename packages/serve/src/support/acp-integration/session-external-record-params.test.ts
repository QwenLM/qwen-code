/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import {
  MAX_EXTERNAL_RECORD_DISPLAY_TEXT_LENGTH,
  MAX_EXTERNAL_RECORD_ID_LENGTH,
  MAX_EXTERNAL_RECORD_MENTION_IDS,
  MAX_EXTERNAL_RECORD_STEP_TITLE_LENGTH,
  MAX_EXTERNAL_RECORD_STEPS,
  MAX_EXTERNAL_RECORD_TEXT_LENGTH,
  parseSessionExternalRecordParams,
} from './session-external-record-params.js';

const mention = (payload: Record<string, unknown>) => ({
  kind: 'agent_mention',
  recordKey: 'mention:client-1',
  modelText: '<agent_mention>hi</agent_mention>',
  payload: { displayText: '@claude hi', mentionedAgentIds: ['a1'], ...payload },
});

const message = (payload: Record<string, unknown>) => ({
  kind: 'agent_message',
  recordKey: 'run-1:result',
  modelText: '<agent_message from="claude">done</agent_message>',
  payload: {
    displayText: 'done',
    author: { agentId: 'a1', name: 'claude' },
    runId: 'run-1',
    status: 'completed',
    ...payload,
  },
});

const ids = (count: number) =>
  Array.from({ length: count }, (_, index) => `id-${index}`);
const steps = (count: number, title = 'Read file') =>
  Array.from({ length: count }, (_, index) => ({
    id: `step-${index}`,
    title,
    status: 'completed',
  }));

describe('parseSessionExternalRecordParams size bounds', () => {
  it('accepts lists at their caps', () => {
    for (const params of [
      mention({
        mentionedAgentIds: ids(MAX_EXTERNAL_RECORD_MENTION_IDS),
        mentionedSquadIds: ids(MAX_EXTERNAL_RECORD_MENTION_IDS),
      }),
      message({
        steps: steps(
          MAX_EXTERNAL_RECORD_STEPS,
          'x'.repeat(MAX_EXTERNAL_RECORD_STEP_TITLE_LENGTH),
        ),
      }),
      mention({ displayText: 'x'.repeat(MAX_EXTERNAL_RECORD_TEXT_LENGTH) }),
      message({
        displayText: 'x'.repeat(MAX_EXTERNAL_RECORD_DISPLAY_TEXT_LENGTH),
      }),
    ]) {
      expect(parseSessionExternalRecordParams(params)).toMatchObject({
        kind: params.kind,
      });
    }
  });

  it('accepts an agent reply as long as the daemon keeps one', () => {
    // The daemon keeps up to 262,144 characters of a run's output; a reply
    // that long must record rather than be refused.
    expect(MAX_EXTERNAL_RECORD_DISPLAY_TEXT_LENGTH).toBeGreaterThanOrEqual(
      262_144,
    );
    expect(
      parseSessionExternalRecordParams(
        message({
          displayText: 'x'.repeat(MAX_EXTERNAL_RECORD_TEXT_LENGTH + 1),
        }),
      ),
    ).toMatchObject({ kind: 'agent_message' });
  });

  it.each([
    [
      'an overlong mention text',
      mention({ displayText: 'x'.repeat(MAX_EXTERNAL_RECORD_TEXT_LENGTH + 1) }),
      /payload\.displayText/,
    ],
    [
      'an overlong agent reply',
      message({
        displayText: 'x'.repeat(MAX_EXTERNAL_RECORD_DISPLAY_TEXT_LENGTH + 1),
      }),
      /payload\.displayText/,
    ],
    [
      'too many agent ids',
      mention({ mentionedAgentIds: ids(MAX_EXTERNAL_RECORD_MENTION_IDS + 1) }),
      /payload\.mentionedAgentIds/,
    ],
    [
      'an overlong agent id',
      mention({
        mentionedAgentIds: ['x'.repeat(MAX_EXTERNAL_RECORD_ID_LENGTH + 1)],
      }),
      /payload\.mentionedAgentIds/,
    ],
    [
      'too many squad ids',
      mention({ mentionedSquadIds: ids(MAX_EXTERNAL_RECORD_MENTION_IDS + 1) }),
      /payload\.mentionedSquadIds/,
    ],
    [
      'a non-string squad id',
      mention({ mentionedSquadIds: [42] }),
      /payload\.mentionedSquadIds/,
    ],
    [
      'too many steps',
      message({ steps: steps(MAX_EXTERNAL_RECORD_STEPS + 1) }),
      /payload\.steps/,
    ],
    [
      'an overlong step title',
      message({
        steps: steps(1, 'x'.repeat(MAX_EXTERNAL_RECORD_STEP_TITLE_LENGTH + 1)),
      }),
      /payload\.steps/,
    ],
    [
      'an overlong step id',
      message({
        steps: [
          {
            id: 'x'.repeat(MAX_EXTERNAL_RECORD_ID_LENGTH + 1),
            title: 'Read file',
            status: 'running',
          },
        ],
      }),
      /payload\.steps/,
    ],
    [
      'a malformed step',
      message({ steps: [{ id: 's1', title: 'Read file', status: 'queued' }] }),
      /payload\.steps/,
    ],
    [
      'non-boolean includeInModelContext',
      mention({ includeInModelContext: 'no' }),
      /payload\.includeInModelContext/,
    ],
    [
      'remoteTarget missing displayName',
      mention({ remoteTarget: { targetKey: 'remote:1' } }),
      /payload\.remoteTarget/,
    ],
    [
      'remoteTarget with overlong targetKey',
      mention({
        remoteTarget: {
          targetKey: 'x'.repeat(MAX_EXTERNAL_RECORD_ID_LENGTH + 1),
          displayName: 'Remote',
        },
      }),
      /payload\.remoteTarget/,
    ],
    [
      'invalid startedAt timestamp',
      message({ startedAt: 'not-a-date' }),
      /payload\.startedAt/,
    ],
    ['negative durationMs', message({ durationMs: -1 }), /payload\.durationMs/],
    [
      'non-integer token usage',
      message({ usage: { inputTokens: 1.5 } }),
      /payload\.usage/,
    ],
  ])('rejects %s', (_name, params, reason) => {
    expect(parseSessionExternalRecordParams(params)).toMatch(reason);
  });

  it('accepts indeterminate status, remoteTarget, timing, usage, and includeInModelContext', () => {
    expect(
      parseSessionExternalRecordParams(
        mention({
          includeInModelContext: false,
          remoteTarget: {
            targetKey: 'tenant-b:reviewer',
            displayName: 'Remote Reviewer',
            remoteSessionId: 'rem-sess-1',
            remotePromptId: 'rem-prompt-1',
            workspaceCwd: '/remote/repo',
            instanceLabel: 'prod-east',
          },
        }),
      ),
    ).toMatchObject({ kind: 'agent_mention' });

    expect(
      parseSessionExternalRecordParams(
        message({
          status: 'indeterminate',
          error: 'gateway stream dropped',
          nativeSessionId: 'rem-sess-1',
          triggerRecordId: 'mention-uuid-1',
          startedAt: '2026-12-15T10:00:00.000Z',
          endedAt: 1797328805000,
          durationMs: 5000,
          usage: {
            inputTokens: 120,
            outputTokens: 45,
            totalTokens: 165,
            thoughtTokens: 10,
            cachedReadTokens: 30,
          },
          includeInModelContext: false,
        }),
      ),
    ).toMatchObject({ kind: 'agent_message' });
  });
});
