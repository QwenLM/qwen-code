import {
  StrictMode,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { createRoot } from 'react-dom/client';
import { ChatEditor } from '../components/ChatEditor';
import { WebShellCustomizationProvider } from '../customization';
import { I18nProvider } from '../i18n';
import type {
  WebShellModelPickerContext,
  WebShellModelPickerItemContext,
  WebShellModelPickerItemDetailsContext,
  WebShellModelPickerMount,
  WebShellModelPickerOptions,
} from '../model-picker';
import { WebShellPortalRootContext } from '../portalRoot';
import { installWebShellShadowStyles } from '../shadowDom';
import { ThemeProvider, type WebShellTheme } from '../themeContext';
import '../styles/globals.css';
import '../styles/standalone.css';

const params = new URLSearchParams(location.search);
const compactModels = params.has('compactModels');
const vendorDemo = params.has('vendors');
const alpha = 'model-alpha(openai)';
const beta = 'model-beta(anthropic)';
const gamma = 'model-gamma(openai)';
// Provider-prefixed names as a multi-provider daemon reports them, plus one
// dated snapshot long enough to exceed the picker's width cap.
const longNames = [
  '[OpenRouter] DeepSeek/deepseek-v4.1-flash',
  '[DashScope] deepseek-v4.1-flash-1214',
  '[Gateway] gemini-4-hydrogen-xhigh',
  'qwen3.5-max-preview-thinking-2026-05-01-1630-extended-context',
];
const vendorModels: Array<{
  id: string;
  label: string;
  authType?: string;
}> = [
  { id: 'qwen3.8-max(openai)', label: 'qwen3.8-max' },
  {
    id: 'deepseek-v4.1-flash(anthropic)',
    label: 'DeepSeek/deepseek-v4.1-flash',
    authType: 'anthropic',
  },
  { id: 'claude-sonnet-4-5(anthropic)', label: 'claude-sonnet-4-5' },
  { id: 'gpt-5-codex(openai)', label: 'gpt-5-codex' },
  { id: 'gemini-2.5-pro(gemini)', label: 'gemini-2.5-pro' },
  { id: 'glm-4.6(openai)', label: 'glm-4.6' },
  { id: 'kimi-k2(openai)', label: 'kimi-k2' },
  { id: 'opaque-model(openai)', label: 'opaque-model' },
];
const models = vendorDemo
  ? vendorModels
  : [
      { id: alpha, label: 'Example Alpha' },
      ...(compactModels
        ? [
            'qwen3.5-max-preview-thinking-2026-05-01-1630-extended-context',
            'qwen3.5-max-preview-thinking-2026-06-15-0930-extended-context',
            'qwen3.5-max-preview-thinking-2026-07-30-2215-extended-context',
          ].map((label) => ({ id: `${label}(openai)`, label }))
        : []),
      ...(params.has('longNames')
        ? longNames.map((label) => ({
            id: `${label}(openai)`,
            label,
            ...(params.get('reasoning') === '1'
              ? {
                  reasoningPreview: {
                    enabled: true,
                    effort: 'xhigh',
                    efforts: ['low', 'medium', 'xhigh'],
                  },
                }
              : {}),
          }))
        : []),
      ...(params.has('manyModels')
        ? Array.from({ length: 20 }, (_, index) => ({
            id: `model-extra-${index}(openai)`,
            label: `Example Extra ${index + 1}`,
          }))
        : []),
      { id: beta, label: 'Example Beta' },
    ];
const unavailableModels = [
  {
    id: gamma,
    label: 'Example Gamma',
    tooltip: 'This model is unavailable in the current demo plan.',
  },
];
const stats = {
  mounts: 0,
  updates: 0,
  disposes: 0,
  actions: 0,
  leftSelections: 0,
  rightSelections: 0,
};

function count(key: keyof typeof stats) {
  stats[key]++;
  document.getElementById('demo-stats')!.textContent = JSON.stringify(stats);
}

function pane(context: WebShellModelPickerContext) {
  return context.sessionId === 'demo-left' ? 'left' : 'right';
}

const mountHeader: WebShellModelPickerMount<WebShellModelPickerContext> = (
  container,
  initial,
) => {
  count('mounts');
  const text = container.ownerDocument.createElement('span');
  text.dataset.demoHeader = pane(initial);
  text.style.cssText =
    'display:block;padding:8px;font-size:12px;line-height:18px';
  if (params.has('tallHeader')) text.style.minHeight = '220px';
  container.append(text);
  const update = (context: WebShellModelPickerContext) => {
    text.textContent = `${pane(context)}: ${context.currentModelId ?? 'none'}`;
    text.dataset.currentModel = context.currentModelId;
    text.dataset.composerId = context.composerId;
    text.dataset.sessionId = context.sessionId;
    text.dataset.workspaceCwd = context.workspaceCwd;
    text.dataset.theme = context.theme;
  };
  update(initial);
  return {
    update(context) {
      count('updates');
      update(context);
    },
    dispose() {
      count('disposes');
      text.remove();
    },
  };
};

const mountRow: WebShellModelPickerMount<WebShellModelPickerItemContext> = (
  container,
  initial,
) => {
  count('mounts');
  let context = initial;
  const document = container.ownerDocument;
  const content = document.createElement('span');
  content.dataset.demoModel = initial.model.id;
  content.style.cssText = 'display:flex;align-items:center;gap:10px;width:100%';
  const label = document.createElement('span');
  const effort = document.createElement('span');
  effort.dataset.webShellModelRowEffort = '';
  effort.style.cssText =
    'color:var(--muted-foreground);white-space:nowrap;flex:none';
  const badge = document.createElement('span');
  badge.textContent = 'New';
  badge.dataset.webShellModelNew = '';
  const rate = document.createElement('span');
  rate.textContent = '0.5×';
  rate.dataset.webShellModelRate = '';
  const description = document.createElement('span');
  description.id = `${initial.sessionId}-${initial.model.id}-rate`;
  description.className = 'sr-only';
  description.textContent = 'Special rate of 0.5×.';
  initial.rowElement.setAttribute('aria-describedby', description.id);
  content.append(label, effort, badge, rate, description);
  container.append(content);

  const card = document.createElement('div');
  if (!initial.hoverCardManaged) {
    card.dataset.demoOverlay = initial.model.id;
    card.dataset.demoPane = pane(initial);
    card.setAttribute('role', 'dialog');
    card.setAttribute('aria-label', `${initial.model.label} details`);
    card.hidden = true;
    card.dataset.webShellModelPricing = '';
    card.style.cssText = 'position:fixed;z-index:2000';
    const title = document.createElement('strong');
    title.textContent = 'Credit multiplier';
    const explanation = document.createElement('dl');
    const period = document.createElement('dt');
    period.textContent = 'All day';
    const value = document.createElement('dd');
    value.textContent = rate.textContent;
    explanation.append(period, value);
    const action = document.createElement('button');
    action.type = 'button';
    action.textContent = 'Read model details';
    action.style.cssText =
      'padding:6px;border:1px solid currentColor;border-radius:4px;cursor:pointer';
    action.addEventListener('click', () => count('actions'));
    card.append(title, explanation, action);
    initial.overlayContainer.append(card);
  }

  let restoringFocus = false;
  const show = () => {
    if (context.hoverCardManaged) return;
    const rect = context.rowElement.getBoundingClientRect();
    card.hidden = false;
    const width = card.offsetWidth;
    const left =
      rect.right + 12 + width <= window.innerWidth - 8
        ? rect.right + 12
        : rect.left - width - 12;
    card.style.left = `${Math.max(8, left)}px`;
    card.style.top = `${Math.max(8, Math.min(rect.top, window.innerHeight - 160))}px`;
  };
  const focus = () => {
    if (restoringFocus) return;
    show();
  };
  const leave = (event: PointerEvent | FocusEvent) => {
    if (context.hoverCardManaged) return;
    if (event instanceof PointerEvent && event.pointerType === 'touch') return;
    const next = event.relatedTarget;
    if (
      next instanceof Node &&
      (context.rowElement.contains(next) || card.contains(next))
    ) {
      return;
    }
    card.hidden = true;
  };
  const enter = (event: PointerEvent) => {
    if (event.pointerType !== 'touch') show();
  };
  const touch = (event: MouseEvent) => {
    if (
      params.get('touch') === '1' &&
      (event as PointerEvent).pointerType === 'touch'
    ) {
      event.preventDefault();
      show();
    }
  };
  const escape = (event: KeyboardEvent) => {
    if (event.key !== 'Escape') return;
    event.preventDefault();
    card.hidden = true;
    restoringFocus = true;
    context.rowElement.focus();
    restoringFocus = false;
  };
  if (!initial.hoverCardManaged) {
    initial.rowElement.addEventListener('pointerenter', enter);
    initial.rowElement.addEventListener('pointerleave', leave);
    initial.rowElement.addEventListener('focus', focus);
    initial.rowElement.addEventListener('blur', leave);
    initial.rowElement.addEventListener('click', touch);
    card.addEventListener('pointerleave', leave);
    card.addEventListener('focusout', leave);
    card.addEventListener('keydown', escape);
  } else if (params.get('touch') === '1') {
    initial.rowElement.addEventListener('click', touch);
  }

  const update = (next: WebShellModelPickerItemContext) => {
    context = next;
    label.textContent = next.model.label;
    effort.textContent = next.reasoningLabel ?? '';
    effort.hidden = !next.reasoningLabel;
    content.dataset.selected = String(next.isSelected);
    content.dataset.sessionId = next.sessionId;
  };
  update(initial);
  return {
    update(next) {
      count('updates');
      update(next);
    },
    dispose() {
      count('disposes');
      initial.rowElement.removeEventListener('pointerenter', enter);
      initial.rowElement.removeEventListener('pointerleave', leave);
      initial.rowElement.removeEventListener('focus', focus);
      initial.rowElement.removeEventListener('blur', leave);
      initial.rowElement.removeEventListener('click', touch);
      initial.rowElement.removeAttribute('aria-describedby');
      card.remove();
      content.remove();
    },
  };
};

const failRow: WebShellModelPickerMount<
  WebShellModelPickerItemContext
> = () => {
  if (params.get('failure') === 'throw') {
    throw new Error('Example host mount failed');
  }
  return undefined;
};
const mountDetails: WebShellModelPickerMount<
  WebShellModelPickerItemDetailsContext
> = (container, initial) => {
  if (initial.model.id === gamma) return undefined;
  count('mounts');
  const box = container.ownerDocument.createElement('div');
  box.dataset.demoDetails = initial.model.id;
  box.style.cssText = 'display:grid;gap:4px;font-size:12px;line-height:18px';
  const title = container.ownerDocument.createElement('strong');
  const summary = container.ownerDocument.createElement('span');
  box.append(title, summary);
  container.append(box);
  const update = (context: WebShellModelPickerItemDetailsContext) => {
    title.textContent = context.model.label;
    summary.textContent = `Credit multiplier 0.5× · hasReasoning=${context.hasReasoningControls}`;
  };
  update(initial);
  return {
    update(next) {
      count('updates');
      update(next);
    },
    dispose() {
      count('disposes');
      box.remove();
    },
  };
};

const modelPicker: WebShellModelPickerOptions = {
  mountHeader,
  displayContentByModelId: {
    [alpha]: mountRow,
    [beta]: mountRow,
    [gamma]: params.has('failure') ? failRow : mountRow,
  },
  ...(params.get('details') === '1' ? { mountItemDetails: mountDetails } : {}),
};

function Demo() {
  const [current, setCurrent] = useState({ left: alpha, right: beta });
  const [reasoning, setReasoning] = useState(params.get('reasoning') === '1');
  const [theme, setTheme] = useState<WebShellTheme>(
    params.get('theme') === 'light' ? 'light' : 'dark',
  );
  const [shadow, setShadow] = useState(params.get('shadow') === '1');
  const portalHost = useRef<HTMLDivElement>(null);
  const [portalRoot, setPortalRoot] = useState<HTMLElement | null>(null);
  const customization = useMemo(
    () => ({ modelPicker, fileUploadEnabled: false }),
    [],
  );
  useLayoutEffect(() => {
    const host = portalHost.current!;
    const parent = shadow
      ? (host.shadowRoot ?? host.attachShadow({ mode: 'open' }))
      : host;
    const mount = host.ownerDocument.createElement('div');
    mount.dataset.webShellRoot = '';
    mount.dataset.webShellShadcn = '';
    const removeStyles = shadow
      ? installWebShellShadowStyles(parent as ShadowRoot)
      : () => undefined;
    parent.append(mount);
    setPortalRoot(mount);
    return () => {
      setPortalRoot(null);
      mount.remove();
      removeStyles();
    };
  }, [shadow]);
  useLayoutEffect(() => {
    const className = `theme-${theme}${theme === 'dark' ? ' dark' : ''}`;
    document.documentElement.className = className;
    if (portalRoot) portalRoot.className = className;
  }, [portalRoot, theme]);
  useEffect(() => {
    const update = (event: Event) => {
      const change = (
        event as CustomEvent<{ pane: 'left' | 'right'; modelId: string }>
      ).detail;
      setCurrent((previous) => ({
        ...previous,
        [change.pane]: change.modelId,
      }));
    };
    window.addEventListener('model-picker-current-model', update);
    return () =>
      window.removeEventListener('model-picker-current-model', update);
  }, []);

  return (
    <I18nProvider language="en">
      <ThemeProvider value={theme}>
        <WebShellCustomizationProvider value={customization}>
          <WebShellPortalRootContext.Provider value={portalRoot}>
            <main
              data-web-shell-root=""
              data-web-shell-shadcn=""
              className={`theme-${theme}${theme === 'dark' ? ' dark' : ''}`}
              style={{
                minHeight: '100vh',
                padding: 24,
                fontFamily: 'system-ui, sans-serif',
                color: 'var(--foreground)',
                background: 'var(--background)',
              }}
            >
              <h1>Model picker content</h1>
              <p>Fictional models and prices for embedding-host acceptance.</p>
              <div style={{ display: 'flex', gap: 16, flexWrap: 'wrap' }}>
                <button onClick={() => setReasoning((value) => !value)}>
                  Toggle reasoning
                </button>
                <button
                  onClick={() =>
                    setTheme((value) => (value === 'dark' ? 'light' : 'dark'))
                  }
                >
                  Toggle theme
                </button>
                <button onClick={() => setShadow((value) => !value)}>
                  Toggle shadow
                </button>
              </div>
              <div
                style={{
                  display: 'flex',
                  gap: 24,
                  flexWrap: 'wrap',
                  marginTop: 160,
                }}
              >
                {(['left', 'right'] as const).map((name) => (
                  <section
                    key={name}
                    data-demo-composer={name}
                    style={{ flex: '1 1 380px', minWidth: 0 }}
                  >
                    <h2>{name} composer</h2>
                    <ChatEditor
                      onSubmit={() => undefined}
                      commands={[]}
                      currentModel={current[name]}
                      availableModels={models}
                      unavailableModels={
                        vendorDemo ? undefined : unavailableModels
                      }
                      visibleToolbarActions={['model']}
                      attachmentsEnabled={false}
                      workspaceFeaturesEnabled={false}
                      disableLegacyHistoryFallback
                      compactOverlays={compactModels}
                      composerScopeKey={`demo-${name}`}
                      modelPickerScope={{
                        sessionId: `demo-${name}`,
                        workspaceId: `workspace-${name}`,
                        workspaceCwd: `/example/${name}`,
                        daemonBaseUrl: `https://${name}.example.invalid/proxy`,
                      }}
                      reasoning={
                        reasoning
                          ? {
                              enabled: true,
                              effort: 'medium',
                              efforts: ['low', 'medium', 'high'],
                            }
                          : undefined
                      }
                      onSelectModel={(id) => {
                        count(
                          name === 'left'
                            ? 'leftSelections'
                            : 'rightSelections',
                        );
                        setCurrent((previous) => ({ ...previous, [name]: id }));
                      }}
                    />
                  </section>
                ))}
              </div>
              <div
                key={String(shadow)}
                ref={portalHost}
                data-demo-portal-host=""
              />
              <button
                data-testid="outside"
                style={{ position: 'fixed', right: 24, bottom: 24 }}
              >
                Outside picker
              </button>
            </main>
          </WebShellPortalRootContext.Provider>
        </WebShellCustomizationProvider>
      </ThemeProvider>
    </I18nProvider>
  );
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <Demo />
  </StrictMode>,
);
