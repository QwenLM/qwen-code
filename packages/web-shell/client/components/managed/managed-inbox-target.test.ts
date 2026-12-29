/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { expect, it } from 'vitest';
import { inboxTarget } from './managed-inbox-target';
import type {
  ManagedAgentPendingAction,
  ManagedAgentPendingPermissionAction,
} from './managed-agent-provider';

const text = JSON.stringify({
  toolName: 'write_file',
  input: { file_path: 'example', content: 'synthetic' },
});
const action: ManagedAgentPendingPermissionAction = {
  sessionId: 'owner',
  actionId: 'a',
  functionCallId: 'call',
  toolName: 'write_file',
  inputRevision: 1,
  policyRevision: 'hosted-tool-approval/1',
  expiresAt: Date.now() + 600000,
  options: [
    { id: 'allow', label: 'Allow' },
    { id: 'deny', label: 'Deny' },
  ],
  inboxResponseEligible: true,
  inputPreview: { text, truncated: false, byteLength: text.length },
};

it('leaves unsupported and incomplete input on the jump path', () => {
  for (const patch of [
    { inboxResponseEligible: undefined },
    { inboxResponseEligible: false },
    { toolName: 'run_shell_command' },
    { toolName: 'exit_plan_mode' },
    { sessionId: 'child' },
    { inputPreview: undefined },
    { inputPreview: { ...action.inputPreview!, truncated: true } },
    { inputPreview: { text: '{}', truncated: false, byteLength: 2 } },
    { inputPreview: { ...action.inputPreview!, byteLength: text.length + 1 } },
    { responseFailureCode: 'action_response_delivery_failed' },
    { options: [{ id: 'allow', label: 'Allow' }] },
  ])
    expect(inboxTarget({ ...action, ...patch }, 'owner')).toBeUndefined();
});

it('rejects non-canonical or unsupported structured questions', () => {
  const baseQuestion = {
    sessionId: 'owner',
    actionId: 'a',
    functionCallId: 'call',
    inputRevision: 1,
    policyRevision: 'hosted-user-question/1',
    expiresAt: Date.now() + 600000,
    inboxResponseEligible: true,
    kind: 'question',
    toolName: 'ask_user_question',
    questions: [
      {
        id: 'q1',
        prompt: 'Pick one',
        multiple: false,
        required: true,
        allowText: true,
        options: [
          { id: 'q1o1', label: 'Red', description: 'Warm' },
          { id: 'q1o2', label: 'Blue', description: 'Cool' },
        ],
      },
    ],
  };
  expect(
    inboxTarget(baseQuestion as unknown as ManagedAgentPendingAction, 'owner'),
  ).toBeDefined();
  const withQuestion = (patch: Record<string, unknown>) =>
    ({
      ...baseQuestion,
      questions: [{ ...baseQuestion.questions[0], ...patch }],
    }) as ManagedAgentPendingAction;
  const patches: ManagedAgentPendingAction[] = [
    { ...baseQuestion, questions: [] },
    {
      ...baseQuestion,
      questions: [1, 2, 3, 4, 5].map((index) => ({
        ...baseQuestion.questions[0],
        id: `q${index}`,
      })),
    },
    withQuestion({ required: false }),
    withQuestion({ multiple: 'no' }),
    withQuestion({ allowText: false }),
    withQuestion({ prompt: ' ' }),
    withQuestion({ id: 'other' }),
    withQuestion({ options: [baseQuestion.questions[0].options[0]] }),
    withQuestion({
      options: [1, 2, 3, 4, 5].map((index) => ({
        ...baseQuestion.questions[0].options[0],
        id: `q1o${index}`,
      })),
    }),
    withQuestion({
      options: [
        { ...baseQuestion.questions[0].options[0], id: 'other' },
        baseQuestion.questions[0].options[1],
      ],
    }),
    withQuestion({
      options: [
        { ...baseQuestion.questions[0].options[0], label: ' ' },
        baseQuestion.questions[0].options[1],
      ],
    }),
    withQuestion({
      options: [
        { ...baseQuestion.questions[0].options[0], description: ' ' },
        baseQuestion.questions[0].options[1],
      ],
    }),
    withQuestion({
      options: [
        { ...baseQuestion.questions[0].options[0], recommended: false },
        baseQuestion.questions[0].options[1],
      ],
    }),
  ];
  for (const invalid of patches)
    expect(inboxTarget(invalid, 'owner')).toBeUndefined();
});
