// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, onTestFinished, vi } from 'vitest';
import type { PermissionRequest } from '../../adapters/types';
import { I18nProvider } from '../../i18n';
import { ToolApproval } from './ToolApproval';
import styles from './ToolApproval.module.css';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const writePath = '/workspace/src/note.md';
const writeRequest: PermissionRequest = {
  id: 'write',
  toolName: 'write_file',
  title: `Writing to ${writePath}`,
  rawInput: { file_path: writePath },
  content: [{ type: 'diff', path: writePath, newText: 'Hello' }],
  options: [
    { id: 'proceed', label: 'Proceed', kind: 'allow_once' },
    { id: 'reject', label: 'Reject', kind: 'reject_once' },
  ],
};

function render(
  request: PermissionRequest,
  variant: 'inline' | 'floating' = 'inline',
) {
  const container = document.body.appendChild(document.createElement('div'));
  const root = createRoot(container);
  onTestFinished(() => {
    act(() => root.unmount());
    container.remove();
  });
  act(() =>
    root.render(
      <I18nProvider language="en">
        <ToolApproval
          request={request}
          variant={variant}
          onConfirm={vi.fn()}
          keyboardActive={false}
          workspaceCwd="/workspace"
        />
      </I18nProvider>,
    ),
  );
  return container.querySelector('[role="alertdialog"]')!;
}

it.each([writePath, 'src/note.md'])(
  'replaces the duplicate write title for %s but still announces the full path',
  (target) => {
    const dialog = render({ ...writeRequest, title: `Writing to ${target}` });
    const heading = document.getElementById(
      dialog.getAttribute('aria-labelledby')!,
    )!;
    expect(heading.querySelector('strong bdi')?.textContent).toBe('note.md');
    expect(dialog.textContent).not.toContain('Writing to');
    expect(dialog.textContent?.split(writePath)).toHaveLength(2);
    const descriptions = dialog.getAttribute('aria-describedby')!.split(' ');
    expect(
      descriptions.map((id) => document.getElementById(id)!.textContent),
    ).toContain(writePath);
  },
);

it('keeps the full write destination outside the floating diff scroll region', () => {
  const dialog = render(
    { ...writeRequest, title: 'Writing to src/note.md' },
    'floating',
  );
  const description = dialog
    .getAttribute('aria-describedby')!
    .split(' ')
    .map((id) => document.getElementById(id))
    .find((element) => element?.textContent === writePath);
  expect(description?.closest('[data-plan-interactive]')).toBeNull();
  expect(dialog.textContent?.split(writePath)).toHaveLength(2);
});

it('keeps the full outside path and warning alongside the write diff', () => {
  const path = '/outside/note.md';
  const dialog = render({
    ...writeRequest,
    title: `Writing to ${path}`,
    rawInput: { file_path: path },
    content: [
      { type: 'text', text: 'Outside workspace' },
      { type: 'diff', path, newText: 'Hello' },
    ],
  });
  expect(dialog.querySelector('[data-plan-interactive] bdi')?.textContent).toBe(
    path,
  );
  expect(dialog.querySelector('pre')?.textContent).toBe('Outside workspace');
});

it.each([
  { title: 'Writing to /outside/note.md' },
  { title: 'Writing to note.md' },
  { title: `Warning: Writing to ${writePath}` },
  { titleIsMachine: false },
  { rawInput: { file_path: '/other/note.md' } },
  { rawInput: { file_path: writePath, description: 'Overwrites local data' } },
  { content: [] },
  { content: [...writeRequest.content, ...writeRequest.content] },
])('keeps the write description for %j', (overrides) => {
  const req: PermissionRequest = { ...writeRequest, ...overrides };
  const dialog = render(req);
  expect(dialog.querySelector(`.${styles.desc}`)?.textContent).toBe(
    req.rawInput?.description ?? req.title,
  );
});
