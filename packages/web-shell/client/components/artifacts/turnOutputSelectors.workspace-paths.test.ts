/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import type { DaemonSessionArtifact } from '@qwen-code/sdk/daemon';
import type { ACPToolCall, Message } from '../../adapters/types';
import { getArtifactsByTurn } from './turnOutputSelectors';

function userMessage(id: string, content: string): Message {
  return { id, role: 'user', content };
}

function toolGroup(id: string, tools: ACPToolCall[]): Message {
  return { id, role: 'tool_group', tools };
}

function messagesRecording(workspacePath: string) {
  return [
    userMessage('u1', 'record root'),
    toolGroup('tg1', [
      {
        callId: 'record-1',
        toolName: 'record_artifact',
        status: 'completed',
        args: { workspacePath },
      },
    ]),
  ];
}

function artifact(id: string, workspacePath: string) {
  return {
    id,
    storage: 'workspace',
    workspacePath,
  } as DaemonSessionArtifact;
}

describe('getArtifactsByTurn workspace containment', () => {
  it('rejects escaped, tilde, and foreign-drive paths under a POSIX root record', () => {
    const messages = messagesRecording('/workspace/project');
    const inside = artifact('inside', '/workspace/project/reports/day1.xlsx');
    const escaped = artifact('escaped', '/workspace/project/../../outside.ts');
    const tilde = artifact('tilde', '~/secrets/a.ts');
    const foreign = artifact('foreign', 'C:\\x\\a.ts');
    expect(
      getArtifactsByTurn(
        messages,
        [inside, escaped, tilde, foreign],
        '/workspace/project',
      ).get('u1'),
    ).toEqual([inside]);
  });

  it('rejects Windows root escapes and associates case-differing inside children', () => {
    const rootMessages = messagesRecording('C:\\project');
    const escaped = artifact('escaped', 'C:\\project\\..\\..\\outside.ts');
    expect(
      getArtifactsByTurn(rootMessages, [escaped], 'C:\\project').has('u1'),
    ).toBe(false);

    const caseMessages = messagesRecording('C:\\PROJECT');
    const inside = artifact('inside', 'c:\\project\\reports\\day1.xlsx');
    expect(
      getArtifactsByTurn(caseMessages, [inside], 'C:\\project').get('u1'),
    ).toEqual([inside]);
  });

  it('rejects POSIX artifacts under a UNC root while accepting relative UNC children', () => {
    const messages = messagesRecording('\\\\server\\share\\repo');
    const foreign = artifact('foreign', '/server/share/repo/a.ts');
    const relative = artifact('relative', 'src\\a.ts');
    expect(
      getArtifactsByTurn(
        messages,
        [foreign, relative],
        '\\\\server\\share\\repo',
      ).get('u1'),
    ).toEqual([relative]);
  });
});
