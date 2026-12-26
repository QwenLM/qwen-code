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
  vi.useRealTimers();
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
      if (reason === 'not current') vi.useFakeTimers();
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
      if (reason === 'not current') {
        expect(result.current.busy).toBe(true);
        await act(async () => {
          vi.advanceTimersByTime(1000);
        });
      }
      expect(initialProps.onEffort).not.toHaveBeenCalled();
      if (reason === 'unsupported') {
        expect(initialProps.close).toHaveBeenCalledOnce();
      } else {
        expect(initialProps.close).not.toHaveBeenCalled();
      }
      expect(result.current.busy).toBe(false);
      expect(localStorage.length).toBe(0);
    },
  );

  it('applies the pending effort once the confirmed model prop catches up', async () => {
    const { result, rerender, write, initialProps } = setup();
    const onEffort = vi.fn(() => true);
    act(() => {
      void result.current.selectModel('b', 'high');
    });
    // The switch resolves before the App's layout sync passes the new
    // currentModel down: the hook must keep waiting instead of dropping the
    // pending effort against the stale prop.
    await act(async () => {
      write.resolve(true);
    });
    expect(result.current.busy).toBe(true);
    expect(initialProps.onEffort).not.toHaveBeenCalled();
    expect(initialProps.close).not.toHaveBeenCalled();
    await act(async () => {
      rerender({
        ...initialProps,
        currentModel: 'b',
        reasoning: { enabled: true, effort: 'low', efforts: ['low', 'high'] },
        onEffort,
      });
    });
    expect(initialProps.onEffort).not.toHaveBeenCalled();
    expect(onEffort).toHaveBeenCalledExactlyOnceWith('high');
    expect(initialProps.close).toHaveBeenCalledOnce();
    expect(result.current.busy).toBe(false);
  });

  it('releases busy on timeout and still applies a late confirmed effort', async () => {
    vi.useFakeTimers();
    const { result, rerender, write, initialProps } = setup();
    act(() => {
      void result.current.selectModel('b', 'high');
    });
    await act(async () => {
      write.resolve(true);
    });
    expect(result.current.busy).toBe(true);
    await act(async () => {
      vi.advanceTimersByTime(1000);
    });
    expect(result.current.busy).toBe(false);
    expect(initialProps.onEffort).not.toHaveBeenCalled();
    expect(initialProps.close).not.toHaveBeenCalled();
    expect(localStorage.length).toBe(0);
    await act(async () => {
      rerender({
        ...initialProps,
        currentModel: 'b',
        reasoning: { enabled: true, effort: 'low', efforts: ['low', 'high'] },
      });
      await Promise.resolve();
    });
    expect(initialProps.onEffort).toHaveBeenCalledExactlyOnceWith('high');
    expect(initialProps.close).toHaveBeenCalledOnce();
  });

  it('drops a pending effort instead of writing it to another session', async () => {
    const { result, rerender, write, initialProps } = setup();
    const onEffort = vi.fn(() => true);
    act(() => {
      void result.current.selectModel('b', 'high');
    });
    await act(async () => {
      write.resolve(true);
    });
    await act(async () => {
      rerender({
        ...initialProps,
        scope: { workspaceCwd: '/one', sessionId: 'second' },
        currentModel: 'b',
        reasoning: { enabled: true, effort: 'low', efforts: ['low', 'high'] },
        onEffort,
      });
      await Promise.resolve();
    });
    expect(onEffort).not.toHaveBeenCalled();
    expect(result.current.busy).toBe(false);
    expect(localStorage.length).toBe(0);
  });

  it('drops empty ids and duplicate stored combinations', () => {
    localStorage.setItem(
      `qwen:composer-effort:${JSON.stringify([undefined, undefined, '/one'])}`,
      JSON.stringify([
        { id: 'b', effort: 'high' },
        { id: 'b', effort: 'high' },
        { id: '', effort: 'low' },
        { id: 'b', effort: 'nope' },
        { id: 'c', effort: 'low' },
        { id: 'd', effort: 'medium' },
        { id: 'e', effort: 'max' },
        { id: 'f', effort: 'low' },
      ]),
    );
    const { result } = setup();
    expect(result.current.recent).toEqual([
      { id: 'b', effort: 'high' },
      { id: 'c', effort: 'low' },
      { id: 'd', effort: 'medium' },
      { id: 'e', effort: 'max' },
    ]);
  });

  it('prunes a stored combination the target model cannot apply', async () => {
    const key = `qwen:composer-effort:${JSON.stringify([undefined, undefined, '/one'])}`;
    localStorage.setItem(
      key,
      JSON.stringify([
        { id: 'b', effort: 'high' },
        { id: 'c', effort: 'low' },
      ]),
    );
    const { result, rerender, write, initialProps } = setup();
    act(() => {
      void result.current.selectModel('b', 'high');
    });
    rerender({
      ...initialProps,
      currentModel: 'b',
      reasoning: undefined,
    });
    await act(async () => {
      write.resolve(true);
    });
    expect(initialProps.onEffort).not.toHaveBeenCalled();
    expect(initialProps.close).toHaveBeenCalledOnce();
    expect(JSON.parse(localStorage.getItem(key)!)).toEqual([
      { id: 'c', effort: 'low' },
    ]);
  });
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
  it('ignores a second effort write while the first is pending', async () => {
    const write = Promise.withResolvers<boolean>();
    const onEffort = vi.fn(() => write.promise);
    const { result, rerender, initialProps } = setup();
    rerender({
      ...initialProps,
      reasoning: { enabled: true, effort: 'low', efforts: ['low', 'high'] },
      onEffort,
    });
    let first: Promise<void> | undefined;
    await act(async () => {
      first = result.current.selectEffort('high');
      void result.current.selectEffort('low');
    });
    expect(onEffort.mock.calls).toEqual([['high']]);
    expect(result.current.busy).toBe(true);
    await act(async () => {
      write.resolve(true);
      await first;
    });
    expect(initialProps.close).toHaveBeenCalledOnce();
    expect(result.current.busy).toBe(false);
  });

  it('does not remember or dismiss on failed effort writes', async () => {
    const { result, rerender, initialProps } = setup();
    rerender({ ...initialProps, onEffort: () => false });
    await act(async () => {
      await result.current.selectEffort('none');
    });
    expect(initialProps.close).not.toHaveBeenCalled();
    expect(localStorage.length).toBe(0);
  });

  it('releases the picker when a model switch is queued for the next turn', async () => {
    const write = Promise.withResolvers<boolean | 'queued'>();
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
    const { result } = renderHook(useComposerEffort, { initialProps });
    await act(async () => {
      void result.current.selectModel('b', 'high');
    });
    expect(result.current.busy).toBe(true);
    await act(async () => {
      write.resolve('queued');
      await write.promise;
    });
    expect(result.current.busy).toBe(false);
    expect(initialProps.onEffort).not.toHaveBeenCalled();
    expect(initialProps.close).toHaveBeenCalledOnce();
    expect(localStorage.length).toBe(0);
  });

  it('keeps picker open when dismiss is false and updates current model without onModel', async () => {
    const onEffort = vi.fn(() => true);
    const close = vi.fn();
    const { result } = renderHook(useComposerEffort, {
      initialProps: {
        scope: { workspaceCwd: '/one', sessionId: 'first' },
        currentModel: 'a',
        reasoning: {
          enabled: true,
          effort: 'low',
          efforts: ['low', 'high'],
        },
        disabled: false,
        onModel: undefined,
        onEffort,
        close,
        open: true,
      },
    });
    await act(async () => {
      await result.current.selectEffort('high', { dismiss: false });
    });
    expect(onEffort).toHaveBeenCalledWith('high');
    expect(close).not.toHaveBeenCalled();

    await act(async () => {
      await result.current.selectModel('a', 'low');
    });
    expect(onEffort).toHaveBeenLastCalledWith('low');
    expect(close).toHaveBeenCalledOnce();
  });
});
