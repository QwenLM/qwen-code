/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import type { BridgeEvent } from '@qwen-code/acp-bridge/eventBus';
import { omitSkillDetailsFromReplayArrays } from '../skill-details-redaction.js';
import { redactWorkflowsFromReplayArrays } from '../workflow-session-gate.js';
import {
  redactSdkSurfaceReplay,
  type SdkSurfaceReplayPayload,
} from './session-replay-redaction.js';

type OraclePayload = Parameters<typeof redactWorkflowsFromReplayArrays>[0];

function legacyOracle<T extends SdkSurfaceReplayPayload>(
  session: T,
  workspaceTrusted: boolean,
): T {
  const shaped = omitSkillDetailsFromReplayArrays(session);
  return workspaceTrusted
    ? shaped
    : (redactWorkflowsFromReplayArrays(
        shaped as unknown as OraclePayload,
      ) as T);
}

const WORKFLOW_CONFIG_OPTIONS = [
  { id: 'model', currentValue: 'qwen' },
  {
    id: 'workflow_mode',
    currentValue: 'off',
    _meta: { 'qwen.workflowMode': { available: false, effective: false } },
  },
  { id: 'reasoning_effort', currentValue: 'high' },
];

const CLEAN_CONFIG_OPTIONS = [
  { id: 'model', currentValue: 'qwen' },
  { id: 'reasoning_effort', currentValue: 'high' },
];

function chunkEvent(id: number, text: string): BridgeEvent {
  return {
    id,
    v: 1,
    type: 'session_update',
    data: {
      sessionId: 'sess-1',
      update: {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text },
      },
    },
  };
}

function commandsEvent(options: {
  id: number;
  wrapped: boolean;
  includeWorkflows?: boolean;
  meta?: Record<string, unknown>;
}): BridgeEvent {
  const update: Record<string, unknown> = {
    sessionUpdate: 'available_commands_update',
    availableCommands: [
      ...(options.includeWorkflows
        ? [{ name: 'workflows', description: 'Run workflows' }]
        : []),
      { name: 'help', description: 'Help' },
    ],
    ...(options.meta !== undefined ? { _meta: options.meta } : {}),
  };
  return {
    id: options.id,
    v: 1,
    type: 'session_update',
    data: options.wrapped ? { sessionId: 'sess-1', update } : update,
  };
}

function configUpdateEvent(
  id: number,
  wrapped: boolean,
  configOptions: unknown[],
): BridgeEvent {
  const update = {
    sessionUpdate: 'config_option_update',
    configOptions,
    _meta: { marker: 'keep' },
  };
  return {
    id,
    v: 1,
    type: 'session_update',
    data: wrapped ? { sessionId: 'sess-1', update } : update,
  };
}

describe('redactSdkSurfaceReplay (copy-on-write)', () => {
  it('returns the exact session and replay array references on a 2 MiB clean trusted payload', () => {
    const bigText = 'a'.repeat(2_048);
    const liveJournal: BridgeEvent[] = Array.from({ length: 1_024 }, (_, i) =>
      chunkEvent(i + 1, bigText),
    );
    const compactedReplay: BridgeEvent[] = [
      chunkEvent(2_000, 'older turn'),
      commandsEvent({
        id: 2_001,
        wrapped: true,
        includeWorkflows: true,
        meta: { availableSkills: ['bugfix'] },
      }),
    ];
    const lifecycleReplay: BridgeEvent[] = [
      { id: 2_002, v: 1, type: 'turn_complete', data: { stopReason: 'end' } },
    ];
    const session = {
      sessionId: 'sess-large',
      state: { configOptions: WORKFLOW_CONFIG_OPTIONS },
      compactedReplay,
      liveJournal,
      lifecycleReplay,
    };

    const result = redactSdkSurfaceReplay(session, true);
    expect(result).toBe(session);
    expect(result.liveJournal).toBe(liveJournal);
    expect(result.compactedReplay).toBe(compactedReplay);
    expect(result.lifecycleReplay).toBe(lifecycleReplay);
    expect(result.state).toBe(session.state);
  });

  it('copies only the affected lane and matching event, keeping untouched lanes and sibling events zero-copy', () => {
    const cleanLiveJournal = Array.from({ length: 200 }, (_, i) =>
      chunkEvent(i + 1, `msg-${i}`),
    );
    const cleanLifecycle: BridgeEvent[] = [
      { id: 900, v: 1, type: 'turn_complete', data: {} },
    ];
    const skillEvent = commandsEvent({
      id: 500,
      wrapped: true,
      meta: {
        availableSkills: ['bugfix'],
        availableSkillDetails: [{ name: 'bugfix', body: 'secret' }],
        keep: true,
      },
    });
    const compactedReplay = [
      chunkEvent(498, 'before'),
      skillEvent,
      chunkEvent(501, 'after'),
    ];
    const session = {
      sessionId: 'sess-partial',
      compactedReplay,
      liveJournal: cleanLiveJournal,
      lifecycleReplay: cleanLifecycle,
    };

    const result = redactSdkSurfaceReplay(session, true);
    expect(result).not.toBe(session);
    expect(result.liveJournal).toBe(cleanLiveJournal);
    expect(result.lifecycleReplay).toBe(cleanLifecycle);
    expect(result.compactedReplay).not.toBe(compactedReplay);
    expect(result.compactedReplay![0]).toBe(compactedReplay[0]);
    expect(result.compactedReplay![2]).toBe(compactedReplay[2]);
    expect(result.compactedReplay![1]).not.toBe(skillEvent);
    expect(result).toEqual(legacyOracle(session, true));
    // Source remains completely unmutated.
    expect(
      (
        skillEvent.data as {
          update: { _meta: Record<string, unknown> };
        }
      ).update._meta['availableSkillDetails'],
    ).toEqual([{ name: 'bugfix', body: 'secret' }]);
  });

  it('returns the exact session reference for a clean untrusted payload', () => {
    const session = {
      sessionId: 'sess-untrusted-clean',
      state: { configOptions: CLEAN_CONFIG_OPTIONS },
      compactedReplay: [
        chunkEvent(1, 'hello'),
        commandsEvent({
          id: 2,
          wrapped: false,
          includeWorkflows: false,
          meta: { availableSkills: ['bugfix'] },
        }),
        configUpdateEvent(3, true, CLEAN_CONFIG_OPTIONS),
      ],
      liveJournal: [chunkEvent(4, 'world')],
      lifecycleReplay: [] as BridgeEvent[],
    };
    const result = redactSdkSurfaceReplay(session, false);
    expect(result).toBe(session);
    expect(result).toEqual(legacyOracle(session, false));
  });

  it('matches the legacy two-pass oracle byte-for-byte across trusted/untrusted and edge shapes', () => {
    const cases: Array<{ name: string; session: SdkSurfaceReplayPayload }> = [
      {
        name: 'wrapped commands with BOTH availableSkillDetails and workflows',
        session: {
          state: { configOptions: WORKFLOW_CONFIG_OPTIONS, extra: 1 },
          compactedReplay: [
            commandsEvent({
              id: 1,
              wrapped: true,
              includeWorkflows: true,
              meta: {
                availableSkills: ['bugfix'],
                availableSkillDetails: [{ name: 'bugfix' }],
              },
            }),
          ],
          liveJournal: [
            commandsEvent({
              id: 2,
              wrapped: false,
              includeWorkflows: true,
              meta: { availableSkillDetails: [{ name: 'only-key' }] },
            }),
            configUpdateEvent(3, true, WORKFLOW_CONFIG_OPTIONS),
          ],
          lifecycleReplay: [
            configUpdateEvent(4, false, WORKFLOW_CONFIG_OPTIONS),
          ],
        },
      },
      {
        name: 'meta with explicit undefined availableSkillDetails key drops empty _meta',
        session: {
          compactedReplay: [
            commandsEvent({
              id: 10,
              wrapped: true,
              meta: { availableSkillDetails: undefined },
            }),
          ],
        },
      },
      {
        name: 'state-only workflow_mode without replay arrays',
        session: {
          state: { configOptions: WORKFLOW_CONFIG_OPTIONS },
        },
      },
      {
        name: 'malformed/non-object data and update fields',
        session: {
          state: null,
          compactedReplay: [
            { id: 20, v: 1, type: 'session_update', data: null },
            { id: 21, v: 1, type: 'session_update', data: ['array'] },
            {
              id: 22,
              v: 1,
              type: 'session_update',
              data: {
                update: null,
                sessionUpdate: 'available_commands_update',
                availableCommands: [{ name: 'workflows', description: 'w' }],
                _meta: { availableSkillDetails: ['x'] },
              },
            },
          ],
          liveJournal: [],
        },
      },
      {
        name: 'empty/absent replay arrays',
        session: {
          compactedReplay: undefined,
          liveJournal: undefined,
          lifecycleReplay: undefined,
        },
      },
    ];

    for (const testCase of cases) {
      for (const workspaceTrusted of [true, false]) {
        const beforeSnapshot = JSON.stringify(testCase.session);
        const actual = redactSdkSurfaceReplay(
          testCase.session,
          workspaceTrusted,
        );
        const expected = legacyOracle(testCase.session, workspaceTrusted);
        expect(
          actual,
          `${testCase.name} (trusted=${workspaceTrusted})`,
        ).toEqual(expected);
        expect(
          JSON.stringify(actual),
          `${testCase.name} JSON (trusted=${workspaceTrusted})`,
        ).toBe(JSON.stringify(expected));
        // Input object must remain unmutated.
        expect(JSON.stringify(testCase.session)).toBe(beforeSnapshot);
      }
    }
  });
});
