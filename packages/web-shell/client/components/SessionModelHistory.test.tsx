// @vitest-environment jsdom
import { act, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import { I18nProvider } from '../i18n';
import {
  DaemonModelHistory,
  ManagedModelHistory,
  ModelHistoryPickerSlot,
  useObservedManagedModelSelections,
} from './SessionModelHistory';
import { projectJavaAgentEvent } from './managed/java-managed-agent-event-projector';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const container = document.createElement('div');
const root = createRoot(container);
function render(node: ReactNode) {
  act(() => root.render(<I18nProvider language="zh-CN">{node}</I18nProvider>));
}
afterEach(() => render(null));
const back = () => container.querySelectorAll('button')[1]!;
const toggle = () => container.querySelector('button')!;
const a = { id: 'qwen-route:a', label: 'same' };
const b = { id: 'qwen-route:b', label: 'same' };
const onBack = vi.fn();
function daemon(
  models: { id: string; label?: string }[],
  sessionId = 's',
  currentModel: string | undefined = b.id,
  disabled = false,
  history: unknown[] = [
    { name: 'https://secret.test' },
    { id: a.id, name: 'same' },
    { id: b.id, name: 'same' },
  ],
  keepStaleTail = false,
) {
  render(
    <DaemonModelHistory
      connection={{
        status: 'connected',
        sessionId,
        currentModel,
        context: {
          v: 1,
          sessionId: 's',
          workspaceCwd: '/demo',
          state: {
            models: {
              _meta: { modelHistory: history },
            },
          },
        },
      }}
      models={models}
      onBack={onBack}
      disabled={disabled}
      keepStaleTail={keepStaleTail}
    />,
  );
}

it('returns only to the exact previous selector and never displays a URL', () => {
  daemon([a, b]);
  expect(toggle().className).toContain('pointer-coarse:min-h-11');
  expect(toggle().className).toContain('shrink');
  expect(back().className).toContain('pointer-coarse:min-h-11');
  expect(toggle().textContent).toContain('same #1 → same #2');
  act(() => toggle().click());
  expect(container.innerHTML).not.toContain('secret');
  expect(back().textContent).toBe('切回');
  act(() => back().click());
  expect(onBack).toHaveBeenCalledWith(a.id);
  daemon([b]);
  expect(back().disabled).toBe(true);
  expect(back().textContent).toBe('不可用');
  expect(back().getAttribute('title')).toBeNull();
  daemon([a, a, b]);
  expect(back().disabled).toBe(true);
  expect(back().getAttribute('title')).toBeNull();
  expect(container.querySelectorAll('li')[1]?.textContent).toContain('不可用');
  daemon([a, b], 's', b.id, true);
  expect(back().disabled).toBe(true);
  daemon([a, b], 'other');
  expect(toggle()).toBeNull();
  daemon([a, b], 's', a.id);
  expect(toggle()).toBeNull();
  daemon([a, b], 's', a.id, false, undefined, true);
  expect(toggle()).not.toBeNull();
  expect(back().disabled).toBe(false);
  expect(back().getAttribute('aria-disabled')).toBe('true');
  onBack.mockClear();
  act(() => back().click());
  expect(onBack).not.toHaveBeenCalled();
});

it('shows only unique catalog labels and never renders address-like names', () => {
  const route = { id: 'route', label: 'openai/gpt-4o' };
  const tagged = { id: 'tag', label: 'qwen2.5:7b' };
  const hostileModels = [
    { id: 'secret-route', label: 'api.secret.example.com/v1' },
    { id: 'metadata-route', label: 'metadata.google.internal' },
    { id: 'localhost-route', label: 'webdav:localhost' },
    { id: 'plain', label: 'my.registry.example/v1' },
    { id: 'tail', label: 'webdav:secret.example_host' },
    { id: 'sibling', label: 'webdav:secret.example' },
    { id: 'webdav-secret', label: 'webdav:secret' },
    { id: 'custom-secret', label: 'custom+thing:secret' },
    { id: 'unknown-local', label: 'unknownscheme:localhost' },
    { id: 'numeric', label: '127.1' },
    { id: 'ipv6', label: '2001:db8::abcd' },
    { id: 'scheme-path', label: 'http:/secret.example/v1' },
    { id: 'unix', label: 'http+unix:/tmp/socket' },
    { id: 'nested', label: 'jar:file:/secret' },
    { id: 'punct', label: 'git-ssh:secret' },
    { id: 'host-docker', label: 'host.docker.internal/v1' },
    { id: 'bracketed-v6', label: '[2001:db8::abcd]' },
    { id: 'bracketed-v6-port', label: '[2001:db8::abcd]:8080' },
    { id: 'bracketed-loopback', label: '[::1]' },
    { id: 'zone-id', label: 'fe80::1%eth0' },
    { id: 'unc', label: '\\\\server\\share' },
    { id: 'registry-port', label: 'registry:8080' },
    { id: 'at-host', label: 'user@host' },
    { id: 'angle-name', label: 'bad<name>' },
    { id: 'control-name', label: 'bad\u0000name' },
    { id: 'too-long', label: 'a'.repeat(129) },
    { id: 'fullwidth-http', label: 'ｈｔｔｐ：／／registry／v1' },
    { id: 'ideographic-host', label: 'secret。example。com' },
    { id: 'sftp-latest', label: 'sftp:latest' },
    { id: 'trailing-dot-ip', label: '10.0.0.1.' },
    { id: 'bracket-short-ip', label: '[127.1] qwen' },
    { id: 'embedded-ip', label: 'model.10.0.0.1' },
  ];
  const missingRows = [
    { id: 'missing-route', name: 'https://stored.example/v1' },
    { name: 'http://secret.example/v1' },
  ];
  for (let offset = 0; offset < hostileModels.length; offset += 16) {
    const batch = hostileModels.slice(offset, offset + 16);
    const history = [
      ...missingRows,
      ...batch.map(({ id }) => ({ id, name: 'safe row name' })),
      { id: route.id, name: 'openai/gpt-4o' },
      { id: tagged.id, name: 'qwen2.5:7b' },
    ];
    render(null);
    daemon([route, tagged, ...batch], 's', tagged.id, false, history);
    expect(toggle().textContent).toContain('openai/gpt-4o → qwen2.5:7b');
    act(() => toggle().click());
    expect(container.querySelectorAll('li')).toHaveLength(history.length);
    const html = container.innerHTML;
    expect(html).not.toContain('secret.example');
    expect(html).not.toContain('metadata');
    expect(html).not.toContain('localhost');
    expect(html).not.toContain('stored.example');
    expect(html).not.toContain('my.registry');
    expect(html).not.toContain('127.1');
    expect(html).not.toContain('db8');
    expect(html).not.toContain('unix');
    expect(html).not.toContain('jar');
    expect(html).not.toContain('git-ssh');
    expect(html).not.toContain('host.docker');
    const text = container.textContent ?? '';
    for (const label of [
      ...hostileModels.map(({ label }) => label),
      '[2001:db8::abcd]:8080',
      'registry:8080',
      'user@host',
      'bad<name>',
    ]) {
      expect(text).not.toContain(label);
    }
  }
});

it('caps the timeline at the latest 20 rows', () => {
  const route = { id: 'route', label: 'openai/gpt-4o' };
  const tagged = { id: 'tag', label: 'qwen2.5:7b' };
  const history = [
    ...Array.from({ length: 23 }, (_, index) => ({
      id: `missing-${index}`,
    })),
    { id: route.id },
    { id: tagged.id },
  ];
  daemon([route, tagged], 's', tagged.id, false, history);
  expect(toggle().textContent).toContain('openai/gpt-4o → qwen2.5:7b');
  act(() => toggle().click());
  expect(container.querySelectorAll('li')).toHaveLength(20);
});

it('keeps preset-generated labels, bare model tags, and parenthetical tags visible', () => {
  const models = [
    { id: 'deepseek', label: '[DeepSeek] deepseek-chat' },
    { id: 'latest', label: 'qwen2.5:latest' },
    { id: 'tag', label: 'ollama/llama3:8b' },
    { id: 'codellama', label: 'codellama:7b' },
    { id: 'mistral', label: 'mistral-small:latest' },
    { id: 'ollama-paren', label: 'Ollama (llama3.1:8b)' },
  ];
  daemon(
    models,
    's',
    'ollama-paren',
    false,
    models.map(({ id }) => ({ id })),
  );
  expect(toggle().textContent).toContain(
    'mistral-small:latest → Ollama (llama3.1:8b)',
  );
  act(() => toggle().click());
  expect(container.querySelectorAll('li')).toHaveLength(models.length);
  expect(container.textContent).toContain('[DeepSeek] deepseek-chat');
  expect(container.textContent).toContain('codellama:7b');
  expect(container.textContent).toContain('Ollama (llama3.1:8b)');
});

it('renders one time element only for parseable history timestamps', () => {
  const models = [
    { id: 'a', label: 'Model A' },
    { id: 'b', label: 'Model B' },
  ];
  const valid = '2026-01-02T03:04:05.000Z';
  daemon(models, 's', 'b', false, [
    { id: 'a', at: valid },
    { id: 'b', at: 'not-a-date' },
  ]);
  act(() => toggle().click());
  const times = container.querySelectorAll('time');
  expect(times).toHaveLength(1);
  expect(times[0].textContent).toBe(
    new Date(Date.parse(valid)).toLocaleString(),
  );
});

it('uses only contiguous Managed revisions from this session and deduplicates replay', () => {
  const event = (revision: number, modelId: string, sessionId = 's') =>
    projectJavaAgentEvent({
      sequence: revision,
      eventId: `e${revision}`,
      sessionId,
      createdAt: 12345,
      type: 'session.model.changed',
      data: { modelId, revision },
      terminal: false,
    })!;
  const props = {
    sessionId: 's',
    models: [
      { modelId: 'alpha', label: 'Alpha' },
      { modelId: 'beta', label: 'Beta' },
    ],
    selection: { modelId: 'beta', revision: 3 },
    onBack: vi.fn(),
  };
  render(
    <ManagedModelHistory
      {...props}
      events={[event(1, 'alpha'), event(2, 'alpha', 'other'), event(3, 'beta')]}
    />,
  );
  expect(toggle()).toBeNull();
  render(
    <ManagedModelHistory
      {...props}
      events={[
        event(1, 'alpha'),
        event(2, 'alpha'),
        event(2, 'alpha'),
        event(3, 'beta'),
      ]}
    />,
  );
  act(() => toggle().click());
  expect(container.querySelectorAll('li')).toHaveLength(2);
  act(() => back().click());
  expect(props.onBack).toHaveBeenCalledWith('alpha');
});

it('accumulates observed Managed selections without bridging revision gaps', () => {
  const props = {
    sessionId: 's',
    models: [
      { modelId: 'alpha', label: 'Alpha' },
      { modelId: 'beta', label: 'Beta' },
      { modelId: 'gamma', label: 'Gamma' },
    ],
    events: [],
    onBack: vi.fn(),
  };
  render(
    <ManagedModelHistory
      {...props}
      selection={{ modelId: 'alpha', revision: 2 }}
    />,
  );
  expect(toggle()).toBeNull();
  render(
    <ManagedModelHistory
      {...props}
      selection={{ modelId: 'beta', revision: 3 }}
    />,
  );
  expect(toggle().textContent).toContain('Alpha → Beta');
  act(() => back().click());
  expect(props.onBack).toHaveBeenCalledWith('alpha');

  render(null);
  render(
    <ManagedModelHistory
      {...props}
      selection={{ modelId: 'alpha', revision: 2 }}
    />,
  );
  render(
    <ManagedModelHistory
      {...props}
      selection={{ modelId: 'gamma', revision: 4 }}
    />,
  );
  expect(toggle()).toBeNull();
});

it('styles and dismisses via ModelHistoryPickerSlot for popover vs sheet', () => {
  const dismiss = vi.fn();
  const handleBack = vi.fn<() => boolean>(() => false);
  const historyNode = (
    <DaemonModelHistory
      connection={{
        status: 'connected',
        sessionId: 's',
        currentModel: b.id,
        context: {
          v: 1,
          sessionId: 's',
          workspaceCwd: '/demo',
          state: {
            models: { _meta: { modelHistory: [{ id: a.id }, { id: b.id }] } },
          },
        },
      }}
      models={[a, b]}
      onBack={handleBack}
    />
  );
  render(
    <ModelHistoryPickerSlot placement="popover" dismiss={dismiss}>
      {historyNode}
    </ModelHistoryPickerSlot>,
  );
  const rootEl = container.querySelector(
    '[data-testid="session-model-history"]',
  );
  expect(rootEl?.className).toContain('w-0');
  expect(rootEl?.className).toContain('border-t');
  act(() => back().click());
  expect(handleBack).toHaveBeenCalledWith(a.id);
  expect(dismiss).not.toHaveBeenCalled();

  handleBack.mockReturnValue(true);
  act(() => back().click());
  expect(dismiss).toHaveBeenCalledTimes(1);

  render(
    <ModelHistoryPickerSlot placement="sheet" busy>
      {historyNode}
    </ModelHistoryPickerSlot>,
  );
  const sheetEl = container.querySelector(
    '[data-testid="session-model-history"]',
  );
  expect(sheetEl?.getAttribute('data-vaul-no-drag')).toBe('');
  expect(sheetEl?.className).toContain('mx-3');
  expect(back().disabled).toBe(false);
  expect(back().getAttribute('aria-disabled')).toBe('true');
  handleBack.mockClear();
  act(() => back().click());
  expect(handleBack).not.toHaveBeenCalled();
});

it('retains hoisted Managed observed selections across unmount and resets on scope change', () => {
  const models = [
    { modelId: 'alpha', label: 'Alpha' },
    { modelId: 'beta', label: 'Beta' },
  ];
  function Host({
    scopeKey,
    open,
    selection,
  }: {
    scopeKey: string;
    open: boolean;
    selection: { modelId: string; revision: number };
  }) {
    const observed = useObservedManagedModelSelections(scopeKey, selection);
    return open ? (
      <ManagedModelHistory
        sessionId={scopeKey}
        events={[]}
        selection={selection}
        observed={observed}
        models={models}
        onBack={vi.fn()}
      />
    ) : null;
  }
  render(
    <Host
      scopeKey="s1"
      open={false}
      selection={{ modelId: 'alpha', revision: 1 }}
    />,
  );
  render(
    <Host
      scopeKey="s1"
      open={true}
      selection={{ modelId: 'beta', revision: 2 }}
    />,
  );
  expect(toggle().textContent).toContain('Alpha → Beta');
  render(
    <Host
      scopeKey="s1"
      open={false}
      selection={{ modelId: 'beta', revision: 2 }}
    />,
  );
  render(
    <Host
      scopeKey="s1"
      open={true}
      selection={{ modelId: 'beta', revision: 2 }}
    />,
  );
  expect(toggle().textContent).toContain('Alpha → Beta');
  render(
    <Host
      scopeKey="s2"
      open={true}
      selection={{ modelId: 'beta', revision: 2 }}
    />,
  );
  expect(toggle()).toBeNull();
});
