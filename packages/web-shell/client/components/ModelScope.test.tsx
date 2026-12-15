// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { describe, it, expect, vi } from 'vitest';
import { I18nProvider } from '../i18n';
import { modelScopeProps, useModelScope } from './ModelScope';
import { readModelBoundary } from '../daemon/session/model-selection';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

describe('model selection scope', () => {
  it('keeps the default opt-in local to one pick and one session', () => {
    const onSelect = vi.fn();
    function Picker({ sessionId }: { sessionId: string }) {
      const { scopeControl, selectModel, pendingModel } = useModelScope(
        {
          busy: true,
          defaultScope: 'Workspace',
          pending: { sessionId, revision: 1, id: 'token', modelId: 'b' },
        },
        { sessionId },
        true,
        onSelect,
        [{ id: 'b', label: 'Beta' }],
        false,
      );
      return (
        <>
          {scopeControl}
          <button data-pick onClick={() => selectModel('x')}>
            X
          </button>
          {pendingModel}
        </>
      );
    }
    const container = document.createElement('div');
    const root = createRoot(container);
    const render = (sessionId: string) =>
      act(() => {
        root.render(
          <I18nProvider language="zh-CN">
            <Picker sessionId={sessionId} />
          </I18nProvider>,
        );
      });
    const click = (query: string) =>
      act(() => container.querySelector<HTMLButtonElement>(query)!.click());
    try {
      render('a');
      expect(container.textContent).toContain('同时设为默认模型（Workspace）');
      expect(container.textContent).toContain('下轮生效：Beta');
      click('[data-pick]');
      click('[role=checkbox]');
      click('[data-pick]');
      click('[data-pick]');
      click('[role=checkbox]');
      render('b');
      click('[data-pick]');
      click('[data-web-shell-model-pending] button');
      expect(onSelect.mock.calls).toEqual([
        ['x'],
        ['x', { defaultScope: 'Workspace' }],
        ['x'],
        ['x'],
        ['b', { cancelPending: 'token' }],
      ]);
    } finally {
      act(() => root.unmount());
    }
  });
  it('rejects stale pending snapshots and does not infer a scope from a workspace', () => {
    const cleared = { sessionId: 'a', epoch: 'old', revision: 2 };
    expect(
      readModelBoundary(
        'a',
        { epoch: 'old', revision: 1, id: 'late' },
        cleared,
      ),
    ).toBe(cleared);
    expect(
      readModelBoundary('a', { epoch: 'new', revision: 0 }, cleared)?.revision,
    ).toBe(0);
    const connection = {
      status: 'connected' as const,
      sessionId: 'a',
      workspaceCwd: '/w',
    };
    expect(modelScopeProps(connection, true).modelControlsDisabled).toBe(true);
    expect(
      modelScopeProps({ ...connection, modelBoundary: cleared }, false)
        .modelScope?.defaultScope,
    ).toBeUndefined();
    expect(
      modelScopeProps(
        {
          ...connection,
          modelBoundary: cleared,
          context: {
            v: 1,
            sessionId: 'a',
            workspaceCwd: '/w',
            state: { _meta: { modelDefaultScope: 'User' } },
          },
        },
        false,
      ).modelScope?.defaultScope,
    ).toBe('User');
  });
});
