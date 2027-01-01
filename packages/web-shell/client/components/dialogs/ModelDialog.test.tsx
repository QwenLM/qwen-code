// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { I18nProvider } from '../../i18n';
import { ModelChannelsEnabledContext } from '../../ModelChannelsEnabledContext';
import { dp } from './dialogStyles';
import { DialogShell } from './DialogShell';
import { ThemeProvider } from '../../themeContext';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

if (!Element.prototype.scrollIntoView) {
  Element.prototype.scrollIntoView = () => {};
}

// The main-mode fallback reads connection.currentModel; auxiliary modes must
// ignore it. A non-empty value is what makes that guard observable.
const connection = vi.hoisted(() => ({ currentModel: 'gpt-4' }));

vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => ({
  useConnection: () => connection,
}));

const { ModelDialog } = await import('./ModelDialog');

let container: HTMLDivElement | null = null;
let root: Root | null = null;

function mount(node: React.ReactNode, showModelChannels = false) {
  // A case may mount several times; without this the earlier roots leak into
  // the document and keep focus, which silences the global Enter listener.
  if (root) {
    const previousRoot = root;
    const previousContainer = container;
    act(() => previousRoot.unmount());
    previousContainer?.remove();
  }
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => {
    root!.render(
      <I18nProvider language="en">
        {showModelChannels ? (
          <ModelChannelsEnabledContext.Provider value>
            {node}
          </ModelChannelsEnabledContext.Provider>
        ) : (
          node
        )}
      </I18nProvider>,
    );
  });
}

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  root = null;
  container = null;
});

function press(key: string, init: KeyboardEventInit = {}) {
  act(() => {
    window.dispatchEvent(new KeyboardEvent('keydown', { key, ...init }));
  });
}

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
      true,
    );
    expect(
      Array.from(container!.querySelectorAll('[data-model-channel-key]')).map(
        (node) => node.textContent,
      ),
    ).toEqual(['#aaaaaaaa', '#bbbbbbbb']);
  });

  it('hides channel badges by default when the channels setting is off', () => {
    mount(
      <ModelDialog
        onSelect={vi.fn()}
        models={[
          {
            id: 'studio',
            label: 'Studio',
            authType: 'openai',
            baseUrl: 'https://a.example/v1',
            channelKey: 'a'.repeat(64),
          },
        ]}
      />,
    );
    expect(container!.querySelector('[data-model-channel-key]')).toBeNull();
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
    press('ArrowDown');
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
    press('Enter');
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
    press('Enter');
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
      press('Enter', { cancelable: true });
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
    press('Enter', { cancelable: true });
    expect(onSelect).toHaveBeenCalledWith('b');

    // After arrowing, Enter confirms the newly highlighted row.
    press('ArrowDown', { cancelable: true });
    press('Enter', { cancelable: true });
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

    press('ArrowDown');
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

it('hides metadata for the disabled advisor selection', () => {
  mount(
    <ModelDialog
      mode="advisor"
      onSelect={vi.fn()}
      currentModelId=""
      models={[{ id: '', label: 'Disabled' }]}
    />,
  );
  expect(container!.textContent).toContain('Disabled');
  expect(container!.textContent).not.toContain('Modality');
  expect(container!.textContent).not.toContain('Context Window');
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

  it('omits the filter input at or below 6 models and renders it above 6 models with keyboard navigation', () => {
    const setSearch = (input: HTMLInputElement, value: string) => {
      const setter = Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        'value',
      )?.set;
      act(() => {
        setter?.call(input, value);
        input.dispatchEvent(new Event('input', { bubbles: true }));
      });
    };

    const sixModels = Array.from({ length: 6 }, (_, i) => ({
      id: `model-${i}(openai)`,
      baseModelId: `model-${i}`,
      label: `Model ${i}`,
      authType: 'openai',
    }));
    mount(
      <ModelDialog
        onSelect={vi.fn()}
        models={sixModels}
        currentModelId="model-0(openai)"
      />,
    );
    expect(container!.querySelector('input[type="search"]')).toBeNull();

    const onSelect = vi.fn();
    const sevenModels = [
      ...sixModels,
      {
        id: 'claude-sonnet(anthropic)',
        baseModelId: 'claude-sonnet',
        label: 'Claude Sonnet',
        authType: 'anthropic',
        baseUrl: 'https://secret:pass@proxy.corp.example:8443/v1',
      },
      {
        id: 'gpt-4o(openai)',
        baseModelId: 'gpt-4o',
        label: 'GPT-4o',
        authType: 'openai',
        baseUrl: 'https://api.openai.com/v1',
      },
    ];
    mount(
      <ModelDialog
        onSelect={onSelect}
        models={sevenModels}
        currentModelId="model-2(openai)"
      />,
    );

    const search = container!.querySelector<HTMLInputElement>(
      'input[type="search"]',
    );
    const list = container!.querySelector<HTMLElement>('[role="listbox"]');
    expect(search).not.toBeNull();
    expect(search?.getAttribute('role')).toBe('combobox');
    expect(search?.getAttribute('aria-controls')).toBe(list?.id);
    expect(search?.getAttribute('aria-activedescendant')).toBe('model-opt-2');

    // Filter by endpoint host (must not match credentials in URL).
    setSearch(search!, 'secret');
    expect(container!.querySelectorAll('[role="option"]')).toHaveLength(0);
    expect(container!.querySelector('[role="status"]')?.textContent).toBe(
      'No models match the filter.',
    );
    expect(list?.getAttribute('aria-activedescendant')).toBeNull();
    press('Enter');
    expect(onSelect).not.toHaveBeenCalled();

    // Filter by host -> matches Claude Sonnet and highlights row 0.
    setSearch(search!, 'proxy.corp.example');
    expect(container!.querySelectorAll('[role="option"]')).toHaveLength(1);
    expect(search?.getAttribute('aria-activedescendant')).toBe('model-opt-0');
    expect(list?.getAttribute('aria-activedescendant')).toBe('model-opt-0');

    // Filter by authType -> ArrowDown moves to second match, Enter confirms it.
    setSearch(search!, 'openai');
    expect(container!.querySelectorAll('[role="option"]')).toHaveLength(7);
    expect(list?.getAttribute('aria-activedescendant')).toBe('model-opt-0');
    press('ArrowDown');
    expect(list?.getAttribute('aria-activedescendant')).toBe('model-opt-1');
    press('Enter');
    expect(onSelect).toHaveBeenCalledWith('model-1(openai)');

    // Clearing search restores highlight back to currentModelId (index 2).
    setSearch(search!, '');
    expect(list?.getAttribute('aria-activedescendant')).toBe('model-opt-2');

    // Disabled rows must not match hidden baseUrl hosts.
    mount(
      <ModelDialog
        onSelect={vi.fn()}
        currentModelId="model-0(openai)"
        models={[
          ...sixModels,
          {
            id: 'stale(openai)',
            label: 'Stale Model',
            authType: 'openai',
            baseUrl: 'https://hidden-disabled.example/v1',
            disabled: true,
          },
        ]}
      />,
    );
    const search2 = container!.querySelector<HTMLInputElement>(
      'input[type="search"]',
    )!;
    setSearch(search2, 'hidden-disabled.example');
    expect(container!.querySelectorAll('[role="option"]')).toHaveLength(0);
  });

  it('renders endpoint host and concise capability hints without leaking credentials or cluttering voice/disabled rows', () => {
    mount(
      <ModelDialog
        mode="main"
        onSelect={vi.fn()}
        currentModelId="vl(openai)"
        models={[
          {
            id: 'vl(openai)',
            label: 'Qwen VL',
            authType: 'openai',
            baseUrl: 'https://user:secret@dashscope.example.com/v1',
            modalities: { image: true, audio: true },
          },
          {
            id: 'coder(qwen-oauth)',
            label: 'Qwen Coder',
            authType: 'qwen-oauth',
            baseUrl: 'https://oauth.hidden.example/v1',
            modalities: { image: false },
          },
          {
            id: 'stale(openai)',
            label: 'Stale Model',
            authType: 'openai',
            baseUrl: 'https://stale.example/v1',
            modalities: { image: true },
            disabled: true,
          },
        ]}
      />,
    );

    const rows = container!.querySelectorAll<HTMLElement>('[role="option"]');
    expect(rows[0]?.textContent).toContain('dashscope.example.com');
    expect(rows[0]?.textContent).not.toContain('secret');
    expect(rows[0]?.textContent).toContain('Vision');
    expect(rows[0]?.textContent).toContain('Audio');

    expect(rows[1]?.textContent).not.toContain('oauth.hidden.example');
    expect(rows[1]?.textContent).not.toContain('Vision');

    expect(rows[2]?.textContent).toContain('Unavailable');
    expect(rows[2]?.textContent).not.toContain('stale.example');
    expect(rows[2]?.textContent).not.toContain('Vision');

    // Voice mode suppresses redundant Audio capability pills.
    mount(
      <ModelDialog
        mode="voice"
        onSelect={vi.fn()}
        currentModelId="asr-1"
        models={[
          {
            id: 'asr-1',
            label: 'Qwen ASR',
            authType: 'openai',
            baseUrl: 'https://voice.example.com/v1',
            modalities: { audio: true },
          },
        ]}
      />,
    );
    const voiceRow = container!.querySelector<HTMLElement>('[role="option"]');
    expect(voiceRow?.textContent).toContain('voice.example.com');
    expect(voiceRow?.textContent).not.toContain('Audio');
  });

  it('prepends defaultOptionLabel for fast, vision, and voice modes, hides detail metadata on it, and skips while loading or errored', () => {
    for (const [mode, label] of [
      ['fast', 'Use main model'],
      ['vision', 'Auto-select'],
      ['voice', 'Disabled'],
    ] as const) {
      const onSelect = vi.fn();
      mount(
        <ModelDialog
          mode={mode}
          onSelect={onSelect}
          currentModelId=""
          defaultOptionLabel={label}
          models={[
            {
              id: 'm1(openai)',
              label: 'Model One',
              authType: 'openai',
              contextWindow: 64000,
            },
          ]}
        />,
      );

      const options =
        container!.querySelectorAll<HTMLElement>('[role="option"]');
      expect(options).toHaveLength(2);
      expect(options[0]?.getAttribute('data-model-id')).toBe('');
      expect(options[0]?.textContent).toContain(label);
      expect(options[0]?.getAttribute('aria-selected')).toBe('true');
      expect(container!.textContent).not.toContain('Context Window');

      act(() => {
        options[0]?.click();
      });
      expect(onSelect).toHaveBeenCalledWith('');
    }

    // Loading and error states must not synthesize a selectable clear row.
    mount(
      <ModelDialog
        mode="fast"
        loading
        onSelect={vi.fn()}
        currentModelId=""
        defaultOptionLabel="Use main model"
        models={[]}
      />,
    );
    expect(container!.querySelectorAll('[role="option"]')).toHaveLength(0);
    expect(container!.textContent).toContain('Loading models…');

    mount(
      <ModelDialog
        mode="vision"
        error={new Error('catalog failed')}
        onSelect={vi.fn()}
        currentModelId=""
        defaultOptionLabel="Auto-select"
        models={[]}
      />,
    );
    expect(container!.querySelectorAll('[role="option"]')).toHaveLength(0);
    expect(container!.querySelector('[role="alert"]')?.textContent).toBe(
      'catalog failed',
    );
  });

  it('does not inherit connection.currentModel in auxiliary modes when currentModelId is omitted', () => {
    mount(
      <ModelDialog
        mode="fast"
        onSelect={vi.fn()}
        models={[
          { id: 'gpt-4', authType: 'openai' },
          { id: 'qwen-flash', authType: 'openai' },
        ]}
      />,
    );
    // Mocked connection.currentModel is 'gpt-4'; auxiliary modes must not mark it selected.
    const selected = container!.querySelectorAll('[aria-selected="true"]');
    expect(selected).toHaveLength(0);
  });
});

describe('ModelDialog connection.currentModel mode guard', () => {
  const models = [
    { id: 'gpt-4', authType: 'openai' },
    { id: 'qwen-flash', authType: 'openai' },
  ];

  it.each([
    'fast',
    'vision',
    'voice',
    'compaction',
    'advisor',
    'image',
  ] as const)('ignores connection.currentModel in %s mode', (mode) => {
    mount(<ModelDialog mode={mode} onSelect={vi.fn()} models={models} />);
    // 'gpt-4' is offered by the catalogue and is the connection's main model,
    // so an unguarded fallback would mark row 0 as the auxiliary current value.
    expect(container!.querySelectorAll('[aria-selected="true"]')).toHaveLength(
      0,
    );
    expect(
      container!.querySelector('[data-model-id="gpt-4"]')?.className,
    ).not.toContain(dp('dialog-current'));
  });

  it('honors connection.currentModel in main mode', () => {
    const onSelect = vi.fn();
    mount(<ModelDialog onSelect={onSelect} models={models} />);
    const selected = container!.querySelectorAll('[aria-selected="true"]');
    expect(selected).toHaveLength(1);
    expect(selected[0]?.getAttribute('data-model-id')).toBe('gpt-4');
    press('Enter', { cancelable: true });
    expect(onSelect).toHaveBeenCalledWith('gpt-4');
  });
});

it('edits a unique video configuration without selecting it or exposing its key', () => {
  const onClick = vi.fn(),
    onSelect = vi.fn();
  const configuration = {
    key: 'key',
    modelId: 'clip',
    authType: 'openai',
    purpose: 'video' as const,
    baseUrl: 'https://example.com/api/v1',
    videoProtocol: 'dashscope-video' as const,
    envKey: 'SECRET_REF',
  };
  const model = { ...configuration, id: 'openai:clip', baseModelId: 'clip' };
  const render = (
    configurations: (typeof configuration & {
      canEditContextWindow?: boolean;
    })[],
  ) =>
    mount(
      <ModelDialog
        mode="video"
        currentModelId={model.id}
        models={[model]}
        editModel={{ configurations, onClick }}
        onSelect={onSelect}
      />,
    );
  render([configuration]);
  expect(container!.textContent).toContain('DashScope Video');
  expect(container!.textContent).not.toContain('SECRET_REF');
  expect(container!.textContent).not.toContain('Text only');
  const edit = () =>
    container!.querySelector<HTMLButtonElement>(
      'button[aria-label="Edit configuration clip"]',
    );
  act(() => edit()!.click());
  expect(onClick).toHaveBeenCalledWith(configuration);
  expect(onSelect).not.toHaveBeenCalled();
  render([configuration, configuration]);
  expect(edit()).toBeNull();
  render([{ ...configuration, canEditContextWindow: false }]);
  expect(edit()).toBeNull();
});
