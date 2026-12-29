// @vitest-environment jsdom

import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import { I18nProvider } from '../../i18n';
import type { ManagedAgentPendingAction } from './managed-agent-provider';
import { ManagedPendingActionsHeader } from './ManagedPendingActionsHeader';

const action: ManagedAgentPendingAction = {
  actionId: 'action-1',
  sessionId: 'parent',
  functionCallId: 'call-1',
  toolName: 'ParentRead',
  inputRevision: 1,
  policyRevision: 'policy-1',
  expiresAt: Date.now() + 60_000,
  options: [{ id: 'allow', label: 'Allow' }],
};

let root: ReturnType<typeof createRoot>;
const onSelect = vi.fn();

async function render(
  selectedAction: ManagedAgentPendingAction | undefined,
  actions: readonly ManagedAgentPendingAction[] = [action],
) {
  await act(async () => {
    root.render(
      <I18nProvider language="en">
        <ManagedPendingActionsHeader
          actions={actions}
          selectedAction={selectedAction}
          sessionId="parent"
          onSelect={onSelect}
        />
      </I18nProvider>,
    );
  });
}

afterEach(() => {
  act(() => root.unmount());
});

it('keeps the sole unselected action readable instead of using the compact strip', async () => {
  document.body.innerHTML = '<div id="root"></div>';
  root = createRoot(document.getElementById('root')!);
  await render(undefined);
  const button = document.querySelector<HTMLButtonElement>('button')!;
  expect(button.textContent).toContain('ParentRead');
  expect(button.getAttribute('aria-pressed')).toBe('false');
  expect(button.className).toContain('flex-col');
  expect(button.className).not.toContain('items-center');

  await render(action);
  expect(button.getAttribute('aria-pressed')).toBe('true');
  expect(button.className).not.toContain('flex-col');
  expect(button.className).toContain('items-center');
});

it('omits the child-source line when a child action is not selected', async () => {
  document.body.innerHTML = '<div id="root"></div>';
  root = createRoot(document.getElementById('root')!);
  const child = { ...action, sessionId: 'child' };
  await render(undefined, [child]);
  expect(document.body.textContent).toContain('child');
  expect(document.body.textContent).not.toContain('Child session request');
  expect(document.body.textContent).not.toContain('undefined');

  await render(child, [child]);
  expect(document.body.textContent).toContain('Child session request · child');
});
