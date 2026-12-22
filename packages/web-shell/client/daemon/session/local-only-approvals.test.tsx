// @vitest-environment jsdom
/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DaemonClient, DaemonHttpError } from '@qwen-code/sdk/daemon';
import { I18nProvider } from '../../i18n';
import type { PermissionRequest } from '../../adapters/types';
import { ToolApproval } from '../../components/messages/ToolApproval';
import { WorkspaceRuntimeContext } from '../../utils/workspace-context';
import type { DaemonWorkspaceContextValue } from '../workspace/types';
import {
  LocalOnlyApprovalClientContext,
  wasRefusedLocalOnly,
} from '../../utils/local-only-approvals';
import {
  isLocalOnlyRefusal,
  noteLocalOnlyRefusal,
} from './local-only-approvals';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const forbidden = (reason: string, overAcp = false) => {
  const fields = { code: 'permission_forbidden', requestId: 'r', reason };
  return new DaemonHttpError(
    403,
    overAcp
      ? { error: 'refused', data: { httpStatus: 403, ...fields } }
      : { error: 'refused', ...fields },
    'refused',
  );
};

describe('isLocalOnlyRefusal', () => {
  it.each([false, true])(
    'recognizes a remote vote refused by local-only (over ACP: %s)',
    (overAcp) => {
      expect(isLocalOnlyRefusal(forbidden('remote_not_allowed', overAcp))).toBe(
        true,
      );
    },
  );

  it('ignores other refusals and errors', () => {
    expect(isLocalOnlyRefusal(forbidden('designated_mismatch'))).toBe(false);
    expect(
      isLocalOnlyRefusal(
        new DaemonHttpError(
          400,
          { code: 'permission_forbidden', reason: 'remote_not_allowed' },
          'x',
        ),
      ),
    ).toBe(false);
    expect(isLocalOnlyRefusal(new Error('remote_not_allowed'))).toBe(false);
  });

  it('remembers only requests refused for that reason', () => {
    const client = new DaemonClient({ baseUrl: 'https://devbox.example' });
    noteLocalOnlyRefusal(
      forbidden('designated_mismatch'),
      client,
      'req-designated',
    );
    noteLocalOnlyRefusal(forbidden('remote_not_allowed'), client, 'req-remote');
    expect(wasRefusedLocalOnly(client, 'req-designated')).toBe(false);
    expect(wasRefusedLocalOnly(client, 'req-remote')).toBe(true);
  });
});

describe('approval card under local-only', () => {
  let root: Root | undefined;
  let container: HTMLDivElement | undefined;

  afterEach(() => {
    act(() => root?.unmount());
    container?.remove();
    root = undefined;
    container = undefined;
  });

  function render(
    requestId: string,
    workspace: { baseUrl: string; permission?: string },
    keyboardActive = true,
  ) {
    const onConfirm = vi.fn();
    const request: PermissionRequest = {
      id: requestId,
      content: [],
      options: [
        { id: 'proceed', label: 'Proceed', kind: 'allow_once' },
        { id: 'reject', label: 'Reject', kind: 'reject_once' },
      ],
    };
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    function connect({ baseUrl, permission }: typeof workspace) {
      const client = new DaemonClient({ baseUrl });
      const value = {
        baseUrl,
        client: new DaemonClient({ baseUrl }),
        capabilities: permission ? { policy: { permission } } : undefined,
      } as unknown as DaemonWorkspaceContextValue;
      act(() =>
        root!.render(
          <I18nProvider language="en">
            <WorkspaceRuntimeContext.Provider key={baseUrl} value={value}>
              <LocalOnlyApprovalClientContext.Provider value={client}>
                <ToolApproval
                  request={request}
                  onConfirm={onConfirm}
                  keyboardActive={keyboardActive}
                />
              </LocalOnlyApprovalClientContext.Provider>
            </WorkspaceRuntimeContext.Provider>
          </I18nProvider>,
        ),
      );
      return client;
    }
    const client = connect(workspace);
    const note = () => container!.textContent ?? '';
    const proceed = () =>
      container!.querySelector<HTMLButtonElement>(
        '[data-option-id="proceed"]',
      )!;
    return { onConfirm, note, proceed, connect, client };
  }

  it('says up front that a choice from another machine may be refused', () => {
    const { note, proceed } = render('req-hint', {
      baseUrl: 'https://devbox.example:4170',
      permission: 'local-only',
    });
    expect(note()).toContain(
      'This daemon accepts approvals only on its own machine, so a choice made here may be refused.',
    );
    expect(proceed().disabled).toBe(false);
  });

  it.each([
    { baseUrl: 'http://127.0.0.1:4170', permission: 'local-only' },
    { baseUrl: 'http://localhost:4170', permission: 'local-only' },
    { baseUrl: 'https://devbox.example', permission: 'first-responder' },
    { baseUrl: 'https://devbox.example' },
  ])('says nothing for $baseUrl under $permission', (workspace) => {
    const { note } = render('req-quiet', workspace);
    expect(note()).not.toContain('only on its own machine');
  });

  it('explains a vote the session client had refused and turns Reject into a cancel', () => {
    const { note, proceed, onConfirm, client } = render('req-refused', {
      baseUrl: 'https://devbox.example',
      permission: 'local-only',
    });
    act(() =>
      noteLocalOnlyRefusal(
        forbidden('remote_not_allowed'),
        client,
        'req-refused',
      ),
    );
    expect(note()).toContain(
      'Approve this request there; from here you can only reject it.',
    );
    expect(container!.querySelector('[role="alert"]')).not.toBeNull();
    expect(proceed().disabled).toBe(true);
    act(() => proceed().click());
    expect(onConfirm).not.toHaveBeenCalled();
    const reject = container!.querySelector<HTMLButtonElement>(
      '[data-option-id="reject"]',
    )!;
    expect(reject.disabled).toBe(false);
    act(() => reject.click());
    expect(onConfirm).toHaveBeenCalledWith('req-refused', '');
  });

  it('moves keyboard focus to Reject after Allow is refused in a split pane', async () => {
    const requestId = 'req-focus-after-refusal';
    const { proceed, onConfirm, client } = render(
      requestId,
      { baseUrl: 'https://devbox.example', permission: 'local-only' },
      false,
    );
    onConfirm.mockImplementationOnce(async () => {
      const error = forbidden('remote_not_allowed');
      noteLocalOnlyRefusal(error, client, requestId);
      throw error;
    });
    act(() => proceed().focus());
    expect(document.activeElement).toBe(proceed());
    await act(async () => proceed().click());

    const reject = container!.querySelector<HTMLButtonElement>(
      '[data-option-id="reject"]',
    )!;
    expect(proceed().disabled).toBe(true);
    expect(proceed().tabIndex).toBe(-1);
    expect(reject.tabIndex).toBe(0);
    expect(document.activeElement).toBe(reject);
    for (const key of ['ArrowUp', 'ArrowDown', 'Home', 'End', 'Escape']) {
      act(() =>
        reject.dispatchEvent(
          new KeyboardEvent('keydown', { key, bubbles: true }),
        ),
      );
      expect(document.activeElement).toBe(reject);
      expect(reject.tabIndex).toBe(0);
    }
    expect(onConfirm.mock.calls).toEqual([
      [requestId, 'proceed'],
      [requestId, ''],
    ]);
  });

  it('makes Reject reachable without pulling focus back from another pane', () => {
    const requestId = 'req-refusal-with-focus-elsewhere';
    const { proceed, client } = render(requestId, {
      baseUrl: 'https://devbox.example',
      permission: 'local-only',
    });
    const otherPane = document.createElement('button');
    container!.appendChild(otherPane);
    act(() => proceed().focus());
    act(() => otherPane.focus());
    act(() =>
      noteLocalOnlyRefusal(forbidden('remote_not_allowed'), client, requestId),
    );

    const reject = container!.querySelector<HTMLButtonElement>(
      '[data-option-id="reject"]',
    )!;
    expect(document.activeElement).toBe(otherPane);
    expect(reject.tabIndex).toBe(0);
    expect(proceed().tabIndex).toBe(-1);
  });

  it('allows the same pending request after switching from LAN to loopback', () => {
    const requestId = 'req-switch-connection';
    const { note, proceed, onConfirm, connect, client } = render(requestId, {
      baseUrl: 'http://192.168.0.10:4170',
      permission: 'local-only',
    });
    act(() =>
      noteLocalOnlyRefusal(forbidden('remote_not_allowed'), client, requestId),
    );
    expect(proceed().disabled).toBe(true);

    connect({ baseUrl: 'http://127.0.0.1:4170', permission: 'local-only' });
    expect(proceed().disabled).toBe(false);
    expect(note()).not.toContain('Approve this request there');
    act(() => proceed().click());
    expect(onConfirm).toHaveBeenCalledWith(requestId, 'proceed');
  });
});
