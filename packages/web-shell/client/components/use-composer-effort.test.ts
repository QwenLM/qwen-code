// @vitest-environment jsdom
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { useComposerEffort } from './use-composer-effort';

function setup() {
  const write = Promise.withResolvers<boolean>();
  const initialProps: Parameters<typeof useComposerEffort>[0] = {
    scope: { workspaceCwd: '/one', sessionId: 'first' },
    currentModel: 'a',
    reasoning: { enabled: true, effort: 'low', efforts: ['low'] },
    disabled: false,
    onModel: vi.fn(() => write.promise),
    onEffort: vi.fn(() => true),
    close: vi.fn(),
    open: true,
  };
  const hook = renderHook(useComposerEffort, { initialProps });
  return { ...hook, write, initialProps };
}

afterEach(() => {
  cleanup();
  localStorage.clear();
});

describe('composer model and effort choices', () => {
  it('waits for the new model and uses its callback, including across sessions but not workspaces', async () => {
    const { result, rerender, write, initialProps } = setup();
    const onEffort = vi.fn(() => true);
    act(() => {
      void result.current.selectModel('b', 'high');
      void result.current.selectModel('c', 'high');
    });
    expect(initialProps.onModel).toHaveBeenCalledExactlyOnceWith('b');
    rerender({
      ...initialProps,
      currentModel: 'b',
      reasoning: { enabled: true, effort: 'low', efforts: ['low', 'high'] },
      onEffort,
    });
    expect(onEffort).not.toHaveBeenCalled();
    await act(async () => {
      write.resolve(true);
    });
    expect(initialProps.onEffort).not.toHaveBeenCalled();
    expect(onEffort).toHaveBeenCalledExactlyOnceWith('high');
    expect(initialProps.close).toHaveBeenCalledOnce();
    rerender({
      ...initialProps,
      scope: { workspaceCwd: '/one', sessionId: 'second' },
    });
    expect(result.current.recent).toEqual([{ id: 'b', effort: 'high' }]);
    rerender({ ...initialProps, scope: { workspaceCwd: '/two' } });
    expect(result.current.recent).toEqual([]);
  });
  it.each(['owner changed', 'failed', 'unsupported', 'not current'])(
    'does not write effort when %s',
    async (reason) => {
      const { result, rerender, write, initialProps } = setup();
      act(() => {
        void result.current.selectModel('b', 'high');
      });
      rerender({
        ...initialProps,
        currentModel: reason === 'not current' ? 'a' : 'b',
        scope:
          reason === 'owner changed'
            ? { workspaceCwd: '/one', sessionId: 'next' }
            : initialProps.scope,
        reasoning: {
          enabled: true,
          effort: 'low',
          efforts: reason === 'unsupported' ? ['low'] : ['low', 'high'],
        },
      });
      await act(async () => {
        write.resolve(reason !== 'failed');
      });
      expect(initialProps.onEffort).not.toHaveBeenCalled();
      expect(initialProps.close).not.toHaveBeenCalled();
      expect(result.current.busy).toBe(false);
      expect(localStorage.length).toBe(0);
    },
  );
  it.each([{ canEnable: false as const }, { enableValue: 'default' as const }])(
    'rejects advertised but locked tiers: %j',
    async (restriction) => {
      const { result, rerender, initialProps } = setup();
      rerender({
        ...initialProps,
        reasoning: {
          enabled: true,
          effort: 'high',
          efforts: ['low', 'high'],
          ...restriction,
        },
      });
      await act(async () => {
        await result.current.selectModel('a', 'low');
      });
      expect(initialProps.onEffort).not.toHaveBeenCalled();
      expect(initialProps.close).not.toHaveBeenCalled();
    },
  );
  it('does not remember or dismiss on failed effort writes', async () => {
    const { result, rerender, initialProps } = setup();
    rerender({ ...initialProps, onEffort: () => false });
    await act(async () => {
      await result.current.selectEffort('none');
    });
    expect(initialProps.close).not.toHaveBeenCalled();
    expect(localStorage.length).toBe(0);
  });
});
