// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { expect, it } from 'vitest';
import {
  flush,
  mockConnection,
  mockWorkspaceActions,
  openComposerSkills,
  renderApp,
  testState,
} from './test/app-fixture';

it('keeps a workspace skill when the host hides only the same-named built-in', async () => {
  mockConnection.sessionId = undefined;
  const skill = { name: 'diff', description: 'Compare project snapshots' };
  mockWorkspaceActions.loadSkillsStatus.mockResolvedValue({
    skills: [{ ...skill, status: 'ok' }],
  });
  const hiddenSlashCommands = ['theme', ' /DIFF ', 'release', 'tasks'];
  const { rerender } = renderApp({
    hiddenSlashCommands,
    hiddenSlashCommandScope: 'builtins',
  });
  await flush();
  await openComposerSkills();

  const editor = testState.latestChatEditorProps;
  expect(editor?.skills).toEqual([skill]);
  expect(editor?.commands?.filter((cmd) => cmd.name === 'diff')).toMatchObject([
    { ...skill, source: 'skill' },
  ]);
  expect(editor?.commands?.map((cmd) => cmd.name)).not.toContain('theme');

  rerender({ hiddenSlashCommands });
  await flush();
  expect(testState.latestChatEditorProps?.skills).toEqual([]);
  expect(
    testState.latestChatEditorProps?.commands?.map((cmd) => cmd.name),
  ).not.toContain('diff');
});
