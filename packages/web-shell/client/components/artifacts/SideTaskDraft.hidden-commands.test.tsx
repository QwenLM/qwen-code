/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// @vitest-environment jsdom

import { StrictMode, type ComponentProps } from 'react';
import { cleanup, render } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { WebShellCustomizationProvider } from '../../customization';
import type { ChatEditor } from '../ChatEditor';
import { SideTaskDraft } from './SideTaskDraft';

const parent = {
  sessionId: 'parent',
  capabilities: { features: [] as string[] },
  commands: [
    { name: 'rename', description: 'Rename', source: 'builtin-command' },
    { name: 'deploy', description: 'Deploy', source: 'skill' },
    { name: 'review', description: 'Review', source: 'skill' },
  ],
  skills: ['deploy', 'review'],
  models: [{ id: 'model' }],
};
let editor: ComponentProps<typeof ChatEditor>;
vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => ({
  useConnection: () => parent,
}));
vi.mock('../../hooks/useApprovalModes', () => ({
  useApprovalModes: () => ['default', 'auto'],
}));
vi.mock('../../hooks/useSubscriptionLogout', () => ({
  useSubscriptionLogout: () => ({ available: false, handleCommand: vi.fn() }),
}));
vi.mock('../../i18n', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../i18n')>()),
  useI18n: () => ({ t: (key: string) => key }),
}));
vi.mock('../composer/daemon-composer-integrations', () => ({
  DAEMON_COMPOSER_INTEGRATIONS: {},
}));
vi.mock('../ChatEditor', async () => {
  const { forwardRef } = await import('react');
  const ChatEditorMock = forwardRef<unknown, ComponentProps<typeof ChatEditor>>(
    function MockChatEditor(props, _ref) {
      editor = props;
      return null;
    },
  );
  return { ChatEditor: ChatEditorMock };
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

it('filters host-hidden commands and skills through the real customization provider', () => {
  render(
    <StrictMode>
      <WebShellCustomizationProvider
        value={{
          hiddenCommands: new Set(['rename', 'deploy']),
          hiddenSlashCommandScope: 'all',
        }}
      >
        <SideTaskDraft
          draft={{}}
          tabId="local"
          parentSessionId="parent"
          title="Side task"
          createSession={vi.fn()}
          onCreated={vi.fn()}
          onTitleChange={vi.fn()}
          onImageIngestionNotice={vi.fn()}
        />
      </WebShellCustomizationProvider>
    </StrictMode>,
  );
  expect(editor.commands.map((command) => command.name)).not.toContain(
    'rename',
  );
  expect(editor.commands.map((command) => command.name)).not.toContain(
    'deploy',
  );
  expect(editor.commands.map((command) => command.name)).toContain('review');
  expect(editor.skills?.map((skill) => skill.name)).toEqual(['review']);
});

it('hides only builtins when hiddenSlashCommandScope is builtins', () => {
  render(
    <StrictMode>
      <WebShellCustomizationProvider
        value={{
          hiddenCommands: new Set(['rename', 'deploy']),
          hiddenSlashCommandScope: 'builtins',
        }}
      >
        <SideTaskDraft
          draft={{}}
          tabId="local"
          parentSessionId="parent"
          title="Side task"
          createSession={vi.fn()}
          onCreated={vi.fn()}
          onTitleChange={vi.fn()}
          onImageIngestionNotice={vi.fn()}
        />
      </WebShellCustomizationProvider>
    </StrictMode>,
  );
  expect(editor.commands.map((command) => command.name)).not.toContain(
    'rename',
  );
  expect(editor.commands.map((command) => command.name)).toEqual(
    expect.arrayContaining(['deploy', 'review']),
  );
  expect(editor.skills?.map((skill) => skill.name)).toEqual([
    'deploy',
    'review',
  ]);
});
