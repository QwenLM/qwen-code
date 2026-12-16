// @vitest-environment jsdom
import { act, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import { I18nProvider } from '../i18n';
import { DaemonModelHistory, ManagedModelHistory } from './SessionModelHistory';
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
const a = { id: 'qwen-route:a', name: 'same' };
const b = { id: 'qwen-route:b', name: 'same' };
const onBack = vi.fn();
function daemon(
  models: { id: string }[],
  sessionId = 's',
  currentModel = b.id,
  disabled = false,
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
              _meta: { modelHistory: [{ name: 'https://secret.test' }, a, b] },
            },
          },
        },
      }}
      models={models}
      onBack={onBack}
      disabled={disabled}
    />,
  );
}

it('returns only to the exact previous selector and never displays a URL', () => {
  daemon([a, b]);
  expect(toggle().className).toContain('pointer-coarse:min-h-11');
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
  daemon([a, a, b]);
  expect(back().disabled).toBe(true);
  daemon([a, b], 's', b.id, true);
  expect(back().disabled).toBe(true);
  daemon([a, b], 'other');
  expect(toggle()).toBeNull();
  daemon([a, b], 's', a.id);
  expect(toggle()).toBeNull();
});

it('shows provider and tag separators without rendering address-like names', () => {
  const route = { id: 'route', name: 'openai/gpt-4o' };
  const tagged = { id: 'tag', name: 'qwen2.5:7b' };
  render(
    <DaemonModelHistory
      connection={{
        status: 'connected',
        sessionId: 's',
        currentModel: tagged.id,
        context: {
          v: 1,
          sessionId: 's',
          workspaceCwd: '/demo',
          state: {
            models: {
              _meta: {
                modelHistory: [
                  { name: 'http://secret.example/v1' },
                  { name: 'http:/secret.example/v1' },
                  { name: 'git+https:secret.example/v1' },
                  { name: 'http+unix:/tmp/socket' },
                  { name: 'jar:file:/secret' },
                  { name: 'git-ssh:secret.example/v1' },
                  { name: 'http.v2:secret.example/v1' },
                  { name: 'webdav:secret.example/v1' },
                  { name: 'custom+thing:secret.example/v1' },
                  { name: 'jar:file:secret' },
                  { name: 'git-ssh:secret.example' },
                  { name: 'http.v2:secret.example' },
                  { name: 'git-ssh:secret' },
                  { name: 'http.v2:secret' },
                  { name: 'webdav:secret.example' },
                  { name: 'custom+thing:secret.example' },
                  { name: 'jar:secret.example' },
                  { name: 'protox:host.local' },
                  { name: 'unknownscheme:example.com' },
                  { name: '//host/share' },
                  { name: '10.0.0.1' },
                  { name: '10.0.0.1/v1' },
                  { name: '2001:db8::abcd' },
                  route,
                  tagged,
                ],
              },
            },
          },
        },
      }}
      models={[route, tagged]}
      onBack={onBack}
    />,
  );
  expect(toggle().textContent).toContain('openai/gpt-4o → qwen2.5:7b');
  act(() => toggle().click());
  expect(container.innerHTML).not.toContain('secret.example');
  expect(container.innerHTML).not.toContain('//host');
  expect(container.innerHTML).not.toContain('10.0.0.1');
  expect(container.innerHTML).not.toContain('db8');
  expect(container.innerHTML).not.toContain('unix');
  expect(container.innerHTML).not.toContain('jar');
  expect(container.innerHTML).not.toContain('git-ssh');
  expect(container.innerHTML).not.toContain('http.v2');
  expect(container.innerHTML).not.toContain('webdav');
  expect(container.innerHTML).not.toContain('custom+thing');
  expect(container.innerHTML).not.toContain('protox');
  expect(container.innerHTML).not.toContain('unknownscheme');
  expect(container.innerHTML).not.toContain('secret.example');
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
    models: [{ modelId: 'alpha' }, { modelId: 'beta' }],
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
