// @vitest-environment jsdom
import {
  DaemonHttpError,
  type DaemonClient,
  type DaemonSessionTransferTarget,
} from '@qwen-code/sdk/daemon';
import { act, type ComponentProps } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../../i18n';
import { createDeferred } from '../../test/deferred';
import {
  installSidebarDomShims,
  makeSidebarSession,
} from '../../test/sidebarHarness';
import { TransferSessionDialog } from './TransferSessionDialog';
import { pendingTransfers, updateTransfers } from './session-transfer';

installSidebarDomShims();

const baseUrl = 'https://example.org/a?token=private';
const workspace = {
  id: 'source',
  cwd: '/tmp/project',
  primary: false,
  trusted: true,
  workspaceGeneration: 'current',
};
const session = makeSidebarSession('session');
const target = {
  receiverId: 'receiver',
  workspaces: [
    {
      workspaceCwd: '/analysis',
      workspaceId: 'analysis',
      workspaceGeneration: 'new',
    },
  ],
};
const pending = {
  operationId: 'original',
  sessionId: session.sessionId,
  linkName: 'team',
  receiverId: target.receiverId,
  targetWorkspaceId: 'analysis',
  targetWorkspaceGeneration: 'old',
  includeArtifacts: true,
};
const receipt = {
  operationId: pending.operationId,
  sessionId: pending.sessionId,
  linkName: pending.linkName,
  sourceWorkspaceId: workspace.id,
  workspaceId: pending.targetWorkspaceId,
  receiverId: pending.receiverId,
  includeArtifacts: true,
  artifacts: [],
  status: 'completed',
};
const api = {
  sessionArtifactLibrary: vi.fn(),
  listSessionTransferLinks: vi.fn(),
  discoverSessionTransferTarget: vi.fn(),
  getSessionTransferStatus: vi.fn(),
  moveSessionToDaemon: vi.fn(),
};
let root: Root;
let container: HTMLElement;
const client = { workspaceById: vi.fn(() => api) } as unknown as DaemonClient;
const open = vi.fn();
const resolveOpener = vi.fn(() => open);
const onRefresh = vi.fn();
const finishTransfer = vi.fn();
const onTransferStarted = vi.fn(() => finishTransfer);

beforeEach(() => {
  vi.resetAllMocks();
  onTransferStarted.mockReturnValue(finishTransfer);
  api.listSessionTransferLinks.mockResolvedValue(['team', 'other']);
  api.discoverSessionTransferTarget.mockResolvedValue(target);
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  sessionStorage.clear();
});

async function render(
  props: Partial<ComponentProps<typeof TransferSessionDialog>> = {},
) {
  await act(async () =>
    root.render(
      <I18nProvider language="en">
        <TransferSessionDialog
          client={client}
          baseUrl={baseUrl}
          onClose={vi.fn()}
          onRefresh={onRefresh}
          onTransferStarted={onTransferStarted}
          action={{ kind: 'transfer', workspace, session }}
          available
          {...props}
        />
      </I18nProvider>,
    ),
  );
}

async function resume() {
  updateTransfers(baseUrl, workspace.id, pending);
  await render({
    action: { kind: 'transfer', workspace, pending },
    getTransferredSessionOpener: resolveOpener,
  });
}

function button(text: string) {
  return Array.from(document.querySelectorAll('button')).find(
    (el) => el.textContent === text,
  );
}
async function click(text: string) {
  await act(async () => button(text)!.click());
}

async function choose(label: string, name: string) {
  const trigger = document.querySelector<HTMLElement>(
    `[role="combobox"][aria-label="${label}"]`,
  )!;
  await act(async () => {
    trigger.dispatchEvent(
      new KeyboardEvent('keydown', { bubbles: true, key: 'Enter' }),
    );
  });
  const option = Array.from(
    document.querySelectorAll<HTMLElement>('[role="option"]'),
  ).find((el) => el.textContent === name);
  await act(async () => option!.click());
}

describe('move to another instance', () => {
  it('ignores stale discovery, requires both choices, and records the request before submitting', async () => {
    const slow = createDeferred<DaemonSessionTransferTarget>();
    api.discoverSessionTransferTarget.mockReturnValueOnce(slow.promise);
    await render({ canListFiles: true });
    expect(button('Confirm move')!.disabled).toBe(true);
    await choose('Destination instance', 'other');
    await choose('Destination instance', 'team');
    await act(async () =>
      slow.resolve({ receiverId: 'wrong', workspaces: [] }),
    );
    expect(button('Confirm move')!.disabled).toBe(true);
    await choose('Destination workspace', '/analysis');
    expect(api.moveSessionToDaemon).not.toHaveBeenCalled();
    api.moveSessionToDaemon.mockImplementationOnce(async (_, options) => {
      const [saved] = pendingTransfers(baseUrl, workspace.id);
      expect(saved).toEqual({
        ...pending,
        operationId: options.operationId,
        targetWorkspaceGeneration: 'new',
        includeArtifacts: false,
      });
      return {
        ...receipt,
        operationId: options.operationId,
        includeArtifacts: false,
      };
    });
    await click('Confirm move');
    expect(api.moveSessionToDaemon).toHaveBeenCalledWith(
      session.sessionId,
      expect.objectContaining({
        workspaceGeneration: 'current',
        receiverId: 'receiver',
        linkName: 'team',
        targetWorkspaceId: 'analysis',
        targetWorkspaceGeneration: 'new',
        includeArtifacts: false,
      }),
    );
    expect(document.body.textContent).toContain('Session moved');
    expect(api.sessionArtifactLibrary).not.toHaveBeenCalled();
    expect(button('Open session')).toBeUndefined();
    expect(onRefresh).toHaveBeenCalledWith(workspace.cwd);
    expect(onTransferStarted).toHaveBeenCalledExactlyOnceWith(
      session.sessionId,
      workspace.cwd,
    );
    expect(finishTransfer).toHaveBeenCalledExactlyOnceWith(true);
    expect(pendingTransfers(baseUrl, workspace.id)).toEqual([]);
  });

  it('uses optional session titles only for matching file IDs and keeps them out of storage', async () => {
    api.sessionArtifactLibrary.mockResolvedValue({
      sessionId: session.sessionId,
      artifacts: [
        { id: 'one', title: 'Sales report' },
        { id: 'unused', title: 'Other report' },
      ],
    });
    api.moveSessionToDaemon.mockImplementation(async (_, options) => ({
      ...receipt,
      operationId: options.operationId,
      status: 'cleanup_pending',
      artifacts: [
        { artifactId: 'one', status: 'restored', source: 'pending' },
        { artifactId: 'two', status: 'reference', source: 'retained' },
      ],
    }));
    await render({ canListFiles: true });
    await choose('Destination instance', 'team');
    await choose('Destination workspace', '/analysis');
    expect(api.sessionArtifactLibrary).not.toHaveBeenCalled();
    await act(async () =>
      document.querySelector<HTMLElement>('[role="checkbox"]')!.click(),
    );
    expect(api.sessionArtifactLibrary).toHaveBeenCalledWith(session.sessionId, {
      signal: expect.any(AbortSignal),
    });
    await click('Confirm move');
    expect(document.body.textContent).toContain('Sales report');
    expect(document.body.textContent).not.toContain('Other report');
    expect(document.body.textContent).toContain('Reference only');
    expect(JSON.stringify(sessionStorage)).not.toContain('Sales report');
  });

  it.each([true, false])(
    'returns to the chooser only after confirming the rejected move is absent (%s)',
    async (missing) => {
      api.moveSessionToDaemon.mockRejectedValue(
        new DaemonHttpError(
          409,
          { code: 'session_busy', error: 'Session is busy' },
          'conflict',
        ),
      );
      if (missing)
        api.getSessionTransferStatus.mockRejectedValue(
          new DaemonHttpError(404, { code: 'operation_not_found' }, 'unknown'),
        );
      else api.getSessionTransferStatus.mockRejectedValue(new Error('offline'));
      await render();
      await choose('Destination instance', 'team');
      await choose('Destination workspace', '/analysis');
      await click('Confirm move');
      expect(document.body.textContent).toContain('Session is busy');
      expect(Boolean(button('Confirm move'))).toBe(missing);
      expect(Boolean(button('Check status'))).toBe(!missing);
      expect(pendingTransfers(baseUrl, workspace.id)).toHaveLength(
        missing ? 0 : 1,
      );
      expect(api.moveSessionToDaemon).toHaveBeenCalledOnce();
    },
  );

  it('discards the selected workspace as soon as the instance changes', async () => {
    await render();
    await choose('Destination instance', 'team');
    await choose('Destination workspace', '/analysis');
    expect(button('Confirm move')!.disabled).toBe(false);
    await choose('Destination instance', 'other');
    expect(button('Confirm move')!.disabled).toBe(true);
    await render({ available: false });
    expect(button('Confirm move')).toBeUndefined();
    expect(api.moveSessionToDaemon).not.toHaveBeenCalled();
  });

  it('recovers with a read and only retries cleanup on request, even without discovery', async () => {
    api.getSessionTransferStatus.mockResolvedValue({
      ...receipt,
      status: 'cleanup_pending',
    });
    api.moveSessionToDaemon.mockResolvedValue({
      ...receipt,
      artifacts: [
        { artifactId: 'one', status: 'restored', source: 'released' },
        {
          artifactId: 'two',
          status: 'restored',
          source: 'retained',
          reason: 'ownership_unverified',
        },
      ],
    });
    await resume();
    expect(api.getSessionTransferStatus).toHaveBeenCalledWith(
      'original',
      expect.any(AbortSignal),
    );
    expect(api.moveSessionToDaemon).not.toHaveBeenCalled();
    expect(resolveOpener).not.toHaveBeenCalled();
    expect(document.body.textContent).toContain('verified copy');
    await click('Retry move');
    expect(api.discoverSessionTransferTarget).not.toHaveBeenCalled();
    const { sessionId, ...options } = pending;
    expect(api.moveSessionToDaemon).toHaveBeenCalledWith(sessionId, {
      ...options,
      workspaceGeneration: 'current',
      signal: expect.any(AbortSignal),
    });
    expect(onRefresh).toHaveBeenCalledWith(workspace.cwd);
    expect(finishTransfer.mock.calls).toEqual([[false], [true]]);
    expect(document.body.textContent).toContain('Released at source');
    expect(document.body.textContent).toContain('Kept at source');
    expect(document.body.textContent).toContain('Exclusive ownership');
    expect(resolveOpener).toHaveBeenCalledWith({
      linkName: 'team',
      receiverId: 'receiver',
      workspaceId: 'analysis',
      sessionId,
    });
    expect(open).not.toHaveBeenCalled();
    await click('Open session');
    expect(open).toHaveBeenCalledOnce();
  });

  it('keeps the same operation through a disconnect and a restart lock', async () => {
    api.getSessionTransferStatus
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValue({ ...receipt, status: 'awaiting_confirmation' });
    api.moveSessionToDaemon
      .mockRejectedValueOnce(
        new DaemonHttpError(409, { code: 'operation_in_progress' }, 'busy'),
      )
      .mockResolvedValue(receipt);
    await resume();
    expect(document.body.textContent).toContain('outcome is unknown');
    expect(button('Retry move')).toBeUndefined();
    await click('Check status');
    await click('Retry move');
    expect(document.body.textContent).toContain('60 seconds');
    expect(pendingTransfers(baseUrl, workspace.id)).toEqual([pending]);
    await click('Check status');
    await click('Retry move');
    expect(api.moveSessionToDaemon).toHaveBeenCalledTimes(2);
    for (const [, options] of api.moveSessionToDaemon.mock.calls) {
      expect(options).toMatchObject({
        operationId: 'original',
        targetWorkspaceGeneration: 'new',
        includeArtifacts: true,
      });
    }
    expect(pendingTransfers(baseUrl, workspace.id)).toEqual([]);
  });

  it('refuses a replacement receiver when refreshing the workspace generation', async () => {
    api.getSessionTransferStatus.mockResolvedValue({
      ...receipt,
      status: 'awaiting_confirmation',
    });
    api.discoverSessionTransferTarget.mockResolvedValue({
      ...target,
      receiverId: 'replacement',
    });
    await resume();
    await click('Retry move');
    expect(document.body.textContent).toContain('destination changed');
    expect(api.moveSessionToDaemon).not.toHaveBeenCalled();
    expect(onRefresh).not.toHaveBeenCalled();
  });

  it.each(['source_changed', 'target_changed'])(
    'keeps %s available for explicit recovery without starting an upload',
    async (status) => {
      api.getSessionTransferStatus.mockResolvedValue({ ...receipt, status });
      api.moveSessionToDaemon.mockResolvedValue({ ...receipt, status });
      await resume();
      expect(document.body.textContent).toContain('Check both copies');
      expect(api.moveSessionToDaemon).not.toHaveBeenCalled();
      await click('Retry move');
      expect(api.discoverSessionTransferTarget).not.toHaveBeenCalled();
      expect(api.moveSessionToDaemon).toHaveBeenCalledWith(
        session.sessionId,
        expect.objectContaining({ operationId: 'original' }),
      );
      expect(resolveOpener).not.toHaveBeenCalled();
      expect(pendingTransfers(baseUrl, workspace.id)).toEqual([pending]);
    },
  );

  it.each([
    { sessionId: 'different' },
    { receiverId: 'different' },
    { workspaceId: 'different' },
    { includeArtifacts: false },
  ])('rejects a mismatched receipt %o', async (mismatch) => {
    api.getSessionTransferStatus.mockResolvedValue({ ...receipt, ...mismatch });
    await resume();
    expect(document.body.textContent).toContain('does not match');
    expect(button('Retry move')).toBeUndefined();
    expect(resolveOpener).not.toHaveBeenCalled();
    expect(onRefresh).not.toHaveBeenCalled();
    expect(pendingTransfers(baseUrl, workspace.id)).toEqual([pending]);
  });

  it('scopes reminders by daemon and workspace, excluding credentials and unrelated moves', async () => {
    api.getSessionTransferStatus.mockRejectedValue(
      new DaemonHttpError(404, { code: 'operation_not_found' }, 'unknown'),
    );
    const other = { ...pending, operationId: 'second', sessionId: 'other' };
    updateTransfers(baseUrl, workspace.id, other);
    await resume();
    expect(document.body.textContent).toContain('No record');
    expect(JSON.stringify(sessionStorage)).not.toContain('private');
    expect(pendingTransfers('https://example.org/b', workspace.id)).toEqual([]);
    expect(pendingTransfers(baseUrl, 'different')).toEqual([]);
    await act(async () => document.querySelector('summary')!.click());
    await click('Stop tracking');
    expect(pendingTransfers(baseUrl, workspace.id)).toEqual([other]);
    expect(api.moveSessionToDaemon).not.toHaveBeenCalled();
  });
});
