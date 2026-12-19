// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { I18nProvider } from '../../i18n';
import { dp } from './dialogStyles';
import { DialogShell } from './DialogShell';
import { ThemeProvider } from '../../themeContext';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

if (!Element.prototype.scrollIntoView) {
  Element.prototype.scrollIntoView = () => {};
}

// ModelDialog only reads `useConnection()`; models/current come in via props here.
vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => ({
  useConnection: () => ({}),
}));

const { ModelDialog } = await import('./ModelDialog');

let container: HTMLDivElement | null = null;
let root: Root | null = null;

function mount(node: React.ReactNode) {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => {
    root!.render(<I18nProvider language="en">{node}</I18nProvider>);
  });
}

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  root = null;
  container = null;
});

describe('ModelDialog current marker', () => {
  it('matches an endpoint-qualified voice setting to a legacy API-key row', () => {
    mount(
      <ModelDialog
        mode="voice"
        onSelect={vi.fn()}
        currentModelId={'openai:qwen3-asr-flash\0https://voice.example/v1'}
        models={[
          {
            id: 'qwen3-asr-flash',
            authType: 'openai',
            baseUrl: 'https://voice.example/v1',
          },
        ]}
      />,
    );
    expect(container!.querySelector('[aria-selected="true"]')).not.toBeNull();
  });
  it('shows subscription voice identity without an API-key field', () => {
    mount(
      <ModelDialog
        mode="voice"
        onSelect={vi.fn()}
        models={[
          {
            id: 'qwen-subscription:qwen3-asr-flash',
            authType: 'qwen-subscription',
            label: 'Qwen ASR',
          },
        ]}
      />,
    );
    expect(container!.textContent).toContain('[qwen-subscription]');
    expect(container!.textContent).not.toContain('API Key');
  });
  it('marks exactly one row current when two models share an id', () => {
    // Two providers expose the same model id "qwen"; `currentModel` is only an
    // id, so both used to be flagged. Only the first match should be current.
    const models = [
      { id: 'qwen', authType: 'a', baseUrl: 'https://a' },
      { id: 'qwen', authType: 'b', baseUrl: 'https://b' },
      { id: 'other', authType: 'c' },
    ];
    mount(
      <ModelDialog onSelect={vi.fn()} models={models} currentModelId="qwen" />,
    );

    const options = Array.from(container!.querySelectorAll('[role="option"]'));
    expect(options).toHaveLength(3);
    const currentClass = dp('dialog-current');
    const marked = options.filter((el) => el.className.includes(currentClass));
    expect(marked).toHaveLength(1);
    expect(marked[0].textContent).toContain('1.');
  });

  it('labels same-name channels with their short key in the main dialog', () => {
    const first = 'a'.repeat(64);
    const second = 'b'.repeat(64);
    mount(
      <ModelDialog
        onSelect={vi.fn()}
        models={[
          {
            id: 'studio',
            label: 'Studio',
            authType: 'openai',
            baseUrl: 'https://a.example/v1',
            channelKey: first,
          },
          {
            id: 'studio',
            label: 'Studio',
            authType: 'openai',
            baseUrl: 'https://b.example/v1',
            channelKey: second,
          },
          { id: 'other', label: 'Other', channelKey: 'https://private' },
        ]}
      />,
    );
    expect(
      Array.from(container!.querySelectorAll('[data-model-channel-key]')).map(
        (node) => node.textContent,
      ),
    ).toEqual(['#aaaaaaaa', '#bbbbbbbb']);
  });

  it('keys rows that differ only by channelKey separately', () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      mount(
        <ModelDialog
          onSelect={vi.fn()}
          models={[
            {
              id: 'studio',
              label: 'Studio',
              authType: 'openai',
              baseUrl: 'https://same.example/v1',
              envKey: 'STUDIO_KEY',
              channelKey: 'a'.repeat(64),
            },
            {
              id: 'studio',
              label: 'Studio',
              authType: 'openai',
              baseUrl: 'https://same.example/v1',
              envKey: 'STUDIO_KEY',
              channelKey: 'b'.repeat(64),
            },
          ]}
        />,
      );
      expect(container!.querySelectorAll('[role="option"]')).toHaveLength(2);
      expect(
        error.mock.calls.some((args) => String(args[0]).includes('same key')),
      ).toBe(false);
    } finally {
      error.mockRestore();
    }
  });

  it('binds aria-selected to the current model, not the roving highlight', () => {
    const models = [{ id: 'a' }, { id: 'b' }, { id: 'c' }];
    mount(
      <ModelDialog onSelect={vi.fn()} models={models} currentModelId="b" />,
    );
    const selected = () =>
      Array.from(container!.querySelectorAll('[aria-selected="true"]'));

    // Only the current model (b) is aria-selected on open.
    expect(selected()).toHaveLength(1);
    expect(selected()[0].textContent).toContain('b');

    // Moving the keyboard highlight must not change which row is aria-selected.
    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown' }));
    });
    expect(selected()).toHaveLength(1);
    expect(selected()[0].textContent).toContain('b');
  });
});

describe('ModelDialog keyboard confirmation', () => {
  it('focuses the model list and confirms its selection when refresh is available', () => {
    const onSelect = vi.fn();
    const refresh = vi.fn();
    mount(
      <ThemeProvider value="dark">
        <DialogShell title="Select model" onClose={vi.fn()}>
          <ModelDialog
            models={[{ id: 'a' }, { id: 'b' }]}
            currentModelId="b"
            onSelect={onSelect}
            modelRefresh={{ refresh, refreshing: false }}
          />
        </DialogShell>
      </ThemeProvider>,
    );
    expect.soft(document.activeElement?.getAttribute('role')).toBe('listbox');
    const refreshButton = document.querySelector<HTMLButtonElement>(
      'button[aria-label="Refresh models"]',
    );
    expect(refreshButton).not.toBeNull();
    expect(refreshButton!.textContent).toBe('');
    expect(refreshButton!.querySelector('svg')).not.toBeNull();
    act(() =>
      document.activeElement!.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'Enter',
          bubbles: true,
          cancelable: true,
        }),
      ),
    );
    expect(onSelect).toHaveBeenCalledWith('b');
    expect(refresh).not.toHaveBeenCalled();
  });

  it('keeps the exact ACP route when confirming a fast model', () => {
    const onSelect = vi.fn();
    const models = [
      { id: 'qwen-route:v1:a', baseModelId: 'shared', label: 'Endpoint A' },
      { id: 'qwen-route:v1:b', baseModelId: 'shared', label: 'Endpoint B' },
    ];
    mount(
      <ModelDialog
        mode="fast"
        onSelect={onSelect}
        models={models}
        currentModelId="qwen-route:v1:b"
      />,
    );
    act(() =>
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' })),
    );
    expect(onSelect).toHaveBeenCalledWith('qwen-route:v1:b');
  });

  it('does not replace an unresolved fast-model pin on Enter', () => {
    const onSelect = vi.fn();
    mount(
      <ModelDialog
        mode="fast"
        onSelect={onSelect}
        models={[{ id: 'qwen-route:v1:a', baseModelId: 'shared' }]}
        currentModelId={'openai:shared\0https://removed.example/v1'}
      />,
    );
    act(() =>
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' })),
    );
    expect(onSelect).not.toHaveBeenCalled();
  });

  it.each([
    { currentModelId: 'removed', models: [{ id: '', name: 'Use main model' }] },
    { currentModelId: 'current', models: [], loading: true },
    {
      currentModelId: 'current',
      models: [],
      error: new Error('Cannot load models'),
    },
  ])(
    'does not reset an advisor selection when it cannot be resolved: %j',
    (props) => {
      const onSelect = vi.fn();
      mount(<ModelDialog mode="advisor" onSelect={onSelect} {...props} />);
      act(() =>
        window.dispatchEvent(
          new KeyboardEvent('keydown', { key: 'Enter', cancelable: true }),
        ),
      );
      expect(onSelect).not.toHaveBeenCalled();
      expect(
        container!
          .querySelector('[role="listbox"]')
          ?.getAttribute('aria-activedescendant'),
      ).toBeNull();
    },
  );
  it('confirms the highlighted model on Enter', () => {
    const onSelect = vi.fn();
    const models = [{ id: 'a' }, { id: 'b' }, { id: 'c' }];
    mount(
      <ModelDialog onSelect={onSelect} models={models} currentModelId="b" />,
    );

    // Enter with no navigation confirms the current model's row.
    act(() => {
      window.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Enter', cancelable: true }),
      );
    });
    expect(onSelect).toHaveBeenCalledWith('b');

    // After arrowing, Enter confirms the newly highlighted row.
    act(() => {
      window.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'ArrowDown', cancelable: true }),
      );
    });
    act(() => {
      window.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Enter', cancelable: true }),
      );
    });
    expect(onSelect).toHaveBeenLastCalledWith('c');
  });
});

describe('ModelDialog highlight follows the current model', () => {
  const models = [{ id: 'a' }, { id: 'b' }, { id: 'c' }];
  const activeDescendant = () =>
    container!
      .querySelector('[role="listbox"]')!
      .getAttribute('aria-activedescendant');

  it('re-syncs the highlight when the current model changes while open', () => {
    mount(
      <ModelDialog onSelect={vi.fn()} models={models} currentModelId="a" />,
    );
    expect(activeDescendant()).toBe('model-opt-0');

    // Another client sharing the session switches the model while the dialog
    // is open: the highlight (and thus detail panel / Enter) must follow.
    act(() => {
      root!.render(
        <I18nProvider language="en">
          <ModelDialog onSelect={vi.fn()} models={models} currentModelId="c" />
        </I18nProvider>,
      );
    });
    expect(activeDescendant()).toBe('model-opt-2');
  });

  it('stops following once the user has navigated', () => {
    mount(
      <ModelDialog onSelect={vi.fn()} models={models} currentModelId="a" />,
    );

    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown' }));
    });
    expect(activeDescendant()).toBe('model-opt-1');

    // The user owns the highlight now — a current-model change must not steal it.
    act(() => {
      root!.render(
        <I18nProvider language="en">
          <ModelDialog onSelect={vi.fn()} models={models} currentModelId="c" />
        </I18nProvider>,
      );
    });
    expect(activeDescendant()).toBe('model-opt-1');
  });
});

it('preserves metadata for the advisor use-main-model selection', () => {
  mount(
    <ModelDialog
      mode="advisor"
      onSelect={vi.fn()}
      currentModelId=""
      models={[{ id: '', label: 'Use main model' }]}
    />,
  );
  expect(container!.textContent).toContain('Use main model');
  expect(container!.textContent).toContain('Modality');
  expect(container!.textContent).toContain('Context Window');
});

it('hides metadata for the disabled image selection', () => {
  mount(
    <ModelDialog
      mode="image"
      onSelect={vi.fn()}
      currentModelId=""
      models={[{ id: '', label: 'Disabled' }]}
    />,
  );
  expect(container!.textContent).toContain('Disabled');
  expect(container!.textContent).not.toContain('API Key');
  expect(container!.textContent).not.toContain('Modality');
});
it('retains an unavailable image selection without offering it for selection', () => {
  const onSelect = vi.fn();
  const selected = 'qwen-subscription:qwen-image-3.0';
  mount(
    <ModelDialog
      mode="image"
      onSelect={onSelect}
      currentModelId={selected}
      models={[
        { id: '', label: 'Disabled' },
        { id: selected, disabled: true },
      ]}
    />,
  );
  const current = container!.querySelector<HTMLElement>(
    '[aria-selected="true"]',
  )!;
  expect(current.dataset.modelId).toBe(selected);
  expect(current.getAttribute('aria-disabled')).toBe('true');
  expect(current.textContent).toContain('Unavailable');
  act(() => current.click());
  expect(onSelect).not.toHaveBeenCalled();
  expect(container!.textContent).not.toContain('API Key');
});

describe('ModelDialog vision highlight', () => {
  it('does not auto-highlight row 0 when the stored vision model is absent', () => {
    const onSelect = vi.fn();
    mount(
      <ModelDialog
        mode="vision"
        onSelect={onSelect}
        currentModelId="old-vision(openai)"
        models={[{ id: 'new-vision(openai)', authType: 'openai' }]}
      />,
    );
    // A stored value the catalog no longer offers must not silently select the
    // first row: one Enter would overwrite a value the user never chose.
    // `aria-selected` marks the *current model*; the keyboard highlight is
    // `aria-activedescendant`, which is what this change controls.
    expect(container!.querySelector('[aria-activedescendant]')).toBeNull();
    act(() => {
      container!.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }),
      );
    });
    expect(onSelect).not.toHaveBeenCalled();
  });

  it('still highlights the stored vision model when the catalog offers it', () => {
    mount(
      <ModelDialog
        mode="vision"
        onSelect={vi.fn()}
        currentModelId="kept-vision(openai)"
        models={[
          { id: 'other(openai)', authType: 'openai' },
          { id: 'kept-vision(openai)', authType: 'openai' },
        ]}
      />,
    );
    const list = container!.querySelector<HTMLElement>(
      '[aria-activedescendant]',
    );
    expect(list?.getAttribute('aria-activedescendant')).toBe('model-opt-1');
  });

  it('does not describe a pinned disabled row as text-only with an unknown context', () => {
    // The stored vision model is no longer in the catalogue, so it is pinned as
    // a disabled row and highlighted on open. It carries no modality facts;
    // claiming "text only / unknown" would contradict what is configured.
    const onSelect = vi.fn();
    mount(
      <ModelDialog
        mode="vision"
        onSelect={onSelect}
        currentModelId="openai:old-vision"
        models={[
          { id: 'other(openai)', authType: 'openai' },
          { id: 'openai:old-vision', label: 'old-vision', disabled: true },
        ]}
      />,
    );
    const list = container!.querySelector<HTMLElement>(
      '[aria-activedescendant]',
    );
    expect(list?.getAttribute('aria-activedescendant')).toBe('model-opt-1');
    expect(container!.textContent).not.toContain('Modality');
    expect(container!.textContent).not.toContain('Context Window');
    expect(container!.textContent).not.toContain('text-only');
  });

  it('renders compaction mode aria-label, hides detail rows on Use main model, and selects models', () => {
    const onSelect = vi.fn();
    mount(
      <ModelDialog
        mode="compaction"
        onSelect={onSelect}
        currentModelId=""
        models={[
          { id: '', label: 'Use main model' },
          {
            id: 'qwen-plus(openai)',
            baseModelId: 'qwen-plus',
            authType: 'openai',
            contextWindow: 131072,
          },
        ]}
      />,
    );
    const list = container!.querySelector<HTMLElement>('[role="listbox"]');
    expect(list?.getAttribute('aria-label')).toBe('Set Compaction Model');
    expect(list?.getAttribute('aria-activedescendant')).toBe('model-opt-0');
    expect(container!.textContent).not.toContain('Context Window');

    const options = container!.querySelectorAll<HTMLElement>('[role="option"]');
    act(() => {
      options[1]?.dispatchEvent(new MouseEvent('mousemove', { bubbles: true }));
    });
    expect(container!.textContent).toContain('Context Window');

    act(() => {
      options[1]?.click();
    });
    expect(onSelect).toHaveBeenCalledWith('qwen-plus(openai)');
  });
});
