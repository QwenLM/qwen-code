// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { I18nProvider } from '../../i18n';
import {
  MAX_DIMENSION,
  MIN_DIMENSION,
  type FixedViewport,
  type WebPreviewState,
} from './web-preview';
import {
  useWebPreviewViewport,
  WebPreviewViewport,
} from './WebPreviewViewport';

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | undefined;
let container: HTMLDivElement | undefined;

afterEach(() => {
  act(() => root?.unmount());
  root = undefined;
  container?.remove();
  container = undefined;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

class ResizeObserverStub {
  static instances: ResizeObserverStub[] = [];
  observed: Element[] = [];
  disconnected = 0;
  private readonly callback: ResizeObserverCallback;

  constructor(callback: ResizeObserverCallback) {
    this.callback = callback;
    ResizeObserverStub.instances.push(this);
  }

  observe(target: Element) {
    this.observed.push(target);
  }

  unobserve() {}

  disconnect() {
    this.observed = [];
    this.disconnected += 1;
  }

  trigger() {
    this.callback([], this as unknown as ResizeObserver);
  }
}

function ViewportProbe({
  viewport,
  onRender,
  active = true,
}: {
  viewport: WebPreviewState['viewport'];
  onRender?: () => void;
  active?: boolean;
}) {
  onRender?.();
  const layout = useWebPreviewViewport(viewport, active);
  return (
    <div>
      <div ref={layout.ref} data-testid="host" />
      <output data-testid="label">{layout.label}</output>
      <output data-testid="style">{JSON.stringify(layout.style)}</output>
      <output data-testid="footprint">
        {JSON.stringify(layout.footprint ?? null)}
      </output>
    </div>
  );
}

function probe() {
  return {
    label: container!.querySelector('[data-testid="label"]')!.textContent,
    style: JSON.parse(
      container!.querySelector('[data-testid="style"]')!.textContent!,
    ) as { width: number | string; height?: number; transform?: string },
    footprint: JSON.parse(
      container!.querySelector('[data-testid="footprint"]')!.textContent!,
    ) as { width: number; height: number } | null,
  };
}

function mockPanelSize(size: { width: number; height: number }) {
  vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockImplementation(
    () => size.width,
  );
  vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockImplementation(
    () => size.height,
  );
}

async function mountViewport({
  fixed,
  label = '',
  onChange = () => {},
}: {
  fixed?: FixedViewport;
  label?: string;
  onChange?: (value: WebPreviewState['viewport']) => void;
}) {
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
  await act(async () => {
    root!.render(
      <I18nProvider language="en">
        <WebPreviewViewport fixed={fixed} label={label} onChange={onChange} />
      </I18nProvider>,
    );
  });
}

async function openPopover() {
  const trigger = container!.querySelector<HTMLButtonElement>(
    '[data-slot="popover-trigger"]',
  )!;
  await act(async () => {
    trigger.click();
  });
  return {
    trigger,
    content: document.querySelector<HTMLElement>(
      '[data-slot="popover-content"]',
    )!,
  };
}

function buttonByText(scope: ParentNode, text: string) {
  return Array.from(scope.querySelectorAll<HTMLButtonElement>('button')).find(
    (button) => button.textContent?.trim() === text,
  );
}

async function setInputValue(input: HTMLInputElement, value: string) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      'value',
    )!.set!.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

describe('useWebPreviewViewport', () => {
  it('caps fit scaling at 100 percent for a small fixed viewport', async () => {
    mockPanelSize({ width: 900, height: 700 });
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
    await act(async () => {
      root!.render(
        <ViewportProbe viewport={{ width: 375, height: 667, zoom: 'fit' }} />,
      );
    });

    expect(probe()).toEqual({
      label: '375 × 667 · 100%',
      style: {
        width: 375,
        height: 667,
        transform: 'scale(1)',
      },
      footprint: { width: 375, height: 667 },
    });
  });

  it('does not observe panel bounds when a fixed zoom ignores them', async () => {
    mockPanelSize({ width: 900, height: 700 });
    ResizeObserverStub.instances = [];
    vi.stubGlobal('ResizeObserver', ResizeObserverStub);
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
    await act(async () => {
      root!.render(
        <ViewportProbe viewport={{ width: 1280, height: 720, zoom: 75 }} />,
      );
    });

    expect(ResizeObserverStub.instances).toHaveLength(0);
    expect(probe().style.transform).toBe('scale(0.75)');
  });

  it('skips re-rendering when measured panel bounds stay unchanged', async () => {
    const size = { width: 900, height: 700 };
    mockPanelSize(size);
    ResizeObserverStub.instances = [];
    vi.stubGlobal('ResizeObserver', ResizeObserverStub);
    let renders = 0;
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
    await act(async () => {
      root!.render(
        <ViewportProbe
          viewport={{ width: 1280, height: 720, zoom: 'fit' }}
          onRender={() => {
            renders += 1;
          }}
        />,
      );
    });
    const observer = ResizeObserverStub.instances[0]!;
    expect(observer.observed).toHaveLength(1);
    await act(async () => {
      observer.trigger();
    });
    const settled = renders;
    await act(async () => {
      observer.trigger();
    });
    expect(renders).toBe(settled);
  });

  it('does not measure or observe while inactive', async () => {
    mockPanelSize({ width: 900, height: 700 });
    ResizeObserverStub.instances = [];
    vi.stubGlobal('ResizeObserver', ResizeObserverStub);
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
    await act(async () => {
      root!.render(
        <ViewportProbe
          viewport={{ width: 1280, height: 720, zoom: 'fit' }}
          active={false}
        />,
      );
    });

    expect(ResizeObserverStub.instances).toHaveLength(0);
    expect(probe().label).toBe('');
  });

  it('uses the panel height when it is the tighter fit constraint', async () => {
    mockPanelSize({ width: 800, height: 400 });
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
    await act(async () => {
      root!.render(
        <ViewportProbe viewport={{ width: 1280, height: 720, zoom: 'fit' }} />,
      );
    });

    const result = probe();
    expect(result.label).toBe('1280 × 720 · 56%');
    expect(result.style.transform).toBe(`scale(${400 / 720})`);
    expect(result.footprint).toEqual({
      width: (1280 * 400) / 720,
      height: 400,
    });
  });

  it('recomputes fit scaling when the observed panel resizes', async () => {
    const size = { width: 900, height: 700 };
    mockPanelSize(size);
    ResizeObserverStub.instances = [];
    vi.stubGlobal('ResizeObserver', ResizeObserverStub);
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
    await act(async () => {
      root!.render(
        <ViewportProbe viewport={{ width: 1280, height: 720, zoom: 'fit' }} />,
      );
    });
    expect(probe().label).toBe('1280 × 720 · 70%');
    expect(ResizeObserverStub.instances[0]!.observed).toHaveLength(1);

    size.width = 640;
    size.height = 360;
    await act(async () => {
      ResizeObserverStub.instances[0]!.trigger();
    });
    expect(probe()).toMatchObject({
      label: '1280 × 720 · 50%',
      style: { transform: 'scale(0.5)' },
      footprint: { width: 640, height: 360 },
    });
  });

  it('subscribes on fit and disconnects when leaving fit or unmounting', async () => {
    mockPanelSize({ width: 900, height: 700 });
    ResizeObserverStub.instances = [];
    vi.stubGlobal('ResizeObserver', ResizeObserverStub);
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
    const renderViewport = (viewport: WebPreviewState['viewport']) => (
      <ViewportProbe viewport={viewport} />
    );
    await act(async () => {
      root!.render(renderViewport({ width: 1280, height: 720, zoom: 75 }));
    });
    expect(ResizeObserverStub.instances).toHaveLength(0);
    expect(probe().style.transform).toBe('scale(0.75)');

    await act(async () => {
      root!.render(renderViewport({ width: 1280, height: 720, zoom: 'fit' }));
    });
    expect(ResizeObserverStub.instances).toHaveLength(1);
    const firstObserver = ResizeObserverStub.instances[0]!;
    expect(firstObserver.observed).toHaveLength(1);
    expect(probe()).toMatchObject({
      label: '1280 × 720 · 70%',
      style: { transform: 'scale(0.703125)' },
    });

    await act(async () => {
      root!.render(renderViewport({ width: 1280, height: 720, zoom: 100 }));
    });
    expect(firstObserver.disconnected).toBe(1);
    expect(probe().style.transform).toBe('scale(1)');

    await act(async () => {
      root!.render(renderViewport({ width: 1280, height: 720, zoom: 'fit' }));
    });
    const secondObserver = ResizeObserverStub.instances[1]!;
    expect(secondObserver.observed).toHaveLength(1);
    await act(async () => root!.unmount());
    root = undefined;
    expect(secondObserver.disconnected).toBe(1);
  });
});

describe('WebPreviewViewport', () => {
  it('keeps the focused custom-width input mounted when the new width applies', async () => {
    function StatefulViewport() {
      const [fixed, setFixed] = useState<FixedViewport>({
        width: 390,
        height: 844,
        zoom: 'fit',
      });
      return (
        <I18nProvider language="en">
          <WebPreviewViewport
            fixed={fixed}
            label={`${fixed.width} × ${fixed.height} · 100%`}
            onChange={(viewport) => {
              if (typeof viewport === 'object') setFixed(viewport);
            }}
          />
        </I18nProvider>
      );
    }

    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
    await act(async () => {
      root!.render(<StatefulViewport />);
    });
    const { content } = await openPopover();
    const input = content.querySelector<HTMLInputElement>(
      'input[name="width"]',
    )!;
    await setInputValue(input, '960');
    await act(async () => {
      input.focus();
    });
    expect(document.activeElement).toBe(input);

    await act(async () => {
      input.form!.dispatchEvent(
        new Event('submit', { bubbles: true, cancelable: true }),
      );
    });
    const current = document.querySelector<HTMLInputElement>(
      '[data-slot="popover-content"] input[name="width"]',
    );
    expect(current).toBe(input);
    expect(document.activeElement).toBe(input);
    expect(input.value).toBe('960');
    expect(
      container
        .querySelector<HTMLButtonElement>('[data-slot="popover-trigger"]')!
        .getAttribute('aria-label'),
    ).toBe('Viewport: 960 × 844 · 100%');
  });

  it('styles the active preset like the other selected controls', async () => {
    await mountViewport({
      fixed: { width: 1280, height: 720, zoom: 100 },
      label: '1280 × 720 · 100%',
    });
    const { content } = await openPopover();

    const active = buttonByText(content, '1280 px')!;
    const inactive = buttonByText(content, '375 px')!;
    expect(active.getAttribute('aria-pressed')).toBe('true');
    expect(active.dataset['variant']).toBe('secondary');
    expect(inactive.getAttribute('aria-pressed')).toBe('false');
    expect(inactive.dataset['variant']).toBe('outline');
    expect(active.className).not.toBe(inactive.className);
  });

  it('does not mark Fit pressed while adaptive mode disables zoom', async () => {
    await mountViewport({});
    let { content } = await openPopover();

    for (const label of ['Fit', '50%', '75%', '100%']) {
      const button = buttonByText(content, label)!;
      expect(button.getAttribute('aria-pressed')).toBe('false');
      expect(button.dataset['variant']).toBe('outline');
    }
    expect(content.querySelector('fieldset')!.disabled).toBe(true);
    expect(buttonByText(content, 'Rotate')!.disabled).toBe(true);

    await act(() => root!.unmount());
    root = undefined;
    container?.remove();
    await mountViewport({
      fixed: { width: 1280, height: 720, zoom: 75 },
      label: '1280 × 720 · 75%',
    });
    ({ content } = await openPopover());
    expect(buttonByText(content, '75%')!.getAttribute('aria-pressed')).toBe(
      'true',
    );
    expect(buttonByText(content, '75%')!.dataset['variant']).toBe('secondary');
    expect(buttonByText(content, 'Fit')!.getAttribute('aria-pressed')).toBe(
      'false',
    );
  });

  it('keeps Rotate outside the Zoom group and disables it without a fixed viewport', async () => {
    await mountViewport({
      fixed: { width: 1280, height: 720, zoom: 100 },
      label: '1280 × 720 · 100%',
    });
    const { content } = await openPopover();
    const group = content.querySelector('fieldset')!;
    expect(group.querySelector('legend')!.textContent).toBe('Zoom');
    expect(
      Array.from(group.querySelectorAll('button')).map((button) =>
        button.textContent?.trim(),
      ),
    ).toEqual(['Fit', '50%', '75%', '100%']);
    const rotate = buttonByText(content, 'Rotate')!;
    expect(group.contains(rotate)).toBe(false);
    expect(rotate.disabled).toBe(false);
  });

  it('marks Fit active for a fixed fit viewport', async () => {
    await mountViewport({
      fixed: { width: 1280, height: 720, zoom: 'fit' },
      label: '1280 × 720 · 100%',
    });
    const { content } = await openPopover();
    const fit = buttonByText(content, 'Fit')!;
    expect(fit.getAttribute('aria-pressed')).toBe('true');
    expect(fit.dataset['variant']).toBe('secondary');
    expect(buttonByText(content, '50%')!.getAttribute('aria-pressed')).toBe(
      'false',
    );
  });

  it('rotates dimensions, preserves zoom and resets the draft', async () => {
    const onChange = vi.fn();
    await mountViewport({
      fixed: { width: 1280, height: 720, zoom: 75 },
      label: '1280 × 720 · 75%',
      onChange,
    });
    const { content } = await openPopover();
    const input = content.querySelector<HTMLInputElement>(
      'input[name="width"]',
    )!;
    await setInputValue(input, '960');
    await act(async () => {
      buttonByText(content, 'Rotate')!.click();
    });
    expect(onChange).toHaveBeenLastCalledWith({
      width: 720,
      height: 1280,
      zoom: 75,
    });
    expect(input.value).toBe('720');
  });

  it('marks the active mode and wires desktop/mobile mode buttons', async () => {
    const onChange = vi.fn();
    await mountViewport({ onChange });
    const desktop = () =>
      container!.querySelector<HTMLButtonElement>(
        'button[aria-label="Desktop width"]',
      )!;
    const mobile = () =>
      container!.querySelector<HTMLButtonElement>(
        'button[aria-label="Mobile width (390 px)"]',
      )!;
    expect(desktop().getAttribute('aria-pressed')).toBe('true');
    expect(desktop().dataset['variant']).toBe('secondary');
    expect(mobile().getAttribute('aria-pressed')).toBe('false');
    expect(mobile().dataset['variant']).toBe('ghost');
    await act(async () => {
      mobile().click();
    });
    expect(onChange).toHaveBeenLastCalledWith('mobile');

    await act(() => root!.unmount());
    root = undefined;
    container?.remove();
    await mountViewport({
      fixed: { width: 390, height: 844, zoom: 'fit' },
      label: '390 × 844 · 100%',
      onChange,
    });
    expect(mobile().getAttribute('aria-pressed')).toBe('true');
    expect(mobile().dataset['variant']).toBe('secondary');
    expect(desktop().getAttribute('aria-pressed')).toBe('false');
    await act(async () => {
      desktop().click();
    });
    expect(onChange).toHaveBeenLastCalledWith('desktop');
  });

  it('submits custom width with fixed zoom, guarded input and Apply button', async () => {
    const onChange = vi.fn();
    await mountViewport({
      fixed: { width: 1280, height: 720, zoom: 75 },
      label: '1280 × 720 · 75%',
      onChange,
    });
    const { content } = await openPopover();
    const input = content.querySelector<HTMLInputElement>(
      'input[name="width"]',
    )!;
    expect(input.type).toBe('number');
    expect(input.required).toBe(true);
    expect(input.min).toBe(String(MIN_DIMENSION));
    expect(input.max).toBe(String(MAX_DIMENSION));
    const apply = buttonByText(content, 'Apply')!;
    expect(apply.type).toBe('submit');
    await setInputValue(input, '960');
    await act(async () => {
      apply.click();
    });
    expect(onChange).toHaveBeenLastCalledWith({
      width: 960,
      height: 720,
      zoom: 75,
    });
  });

  it('keeps the active zoom when choosing a size preset', async () => {
    const onChange = vi.fn();
    await mountViewport({
      fixed: { width: 1280, height: 720, zoom: 75 },
      label: '1280 × 720 · 75%',
      onChange,
    });
    const { content } = await openPopover();
    await act(async () => {
      buttonByText(content, '768 px')!.click();
    });
    expect(onChange).toHaveBeenLastCalledWith({
      width: 768,
      height: 1024,
      zoom: 75,
    });
  });

  it('resets a pending draft when the same preset or zoom is applied', async () => {
    function StatefulViewport() {
      const [fixed, setFixed] = useState<FixedViewport>({
        width: 1440,
        height: 900,
        zoom: 100,
      });
      return (
        <I18nProvider language="en">
          <WebPreviewViewport
            fixed={fixed}
            label={`${fixed.width} × ${fixed.height} · ${fixed.zoom}%`}
            onChange={(viewport) => {
              if (typeof viewport === 'object') setFixed(viewport);
            }}
          />
        </I18nProvider>
      );
    }

    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
    await act(async () => {
      root!.render(<StatefulViewport />);
    });
    const trigger = container.querySelector<HTMLButtonElement>(
      '[data-slot="popover-trigger"]',
    )!;
    const { content } = await openPopover();
    const input = content.querySelector<HTMLInputElement>(
      'input[name="width"]',
    )!;
    await setInputValue(input, '960');
    await act(async () => {
      buttonByText(content, '1440 px')!.click();
    });
    expect(input.value).toBe('1440');
    expect(trigger.getAttribute('aria-label')).toBe(
      'Viewport: 1440 × 900 · 100%',
    );

    await setInputValue(input, '960');
    await act(async () => {
      buttonByText(content, '50%')!.click();
    });
    expect(input.value).toBe('1440');
    expect(trigger.getAttribute('aria-label')).toBe(
      'Viewport: 1440 × 900 · 50%',
    );

    await setInputValue(input, '960');
    await act(async () => {
      buttonByText(content, '50%')!.click();
    });
    expect(input.value).toBe('1440');
    expect(trigger.getAttribute('aria-label')).toBe(
      'Viewport: 1440 × 900 · 50%',
    );

    await setInputValue(input, '777');
    await act(async () => {
      trigger.click();
    });
    expect(document.querySelector('[data-slot="popover-content"]')).toBeNull();
    await act(async () => {
      trigger.click();
    });
    expect(
      document.querySelector<HTMLInputElement>(
        '[data-slot="popover-content"] input[name="width"]',
      )!.value,
    ).toBe('1440');
  });

  it('resyncs external viewport changes without resetting on unrelated mobile rerenders', async () => {
    const renderStatic = (fixed: FixedViewport) => (
      <I18nProvider language="en">
        <WebPreviewViewport
          fixed={fixed}
          label={`${fixed.width} × ${fixed.height} · 100%`}
          onChange={() => {}}
        />
      </I18nProvider>
    );
    await mountViewport({
      fixed: { width: 1440, height: 900, zoom: 100 },
      label: '1440 × 900 · 100%',
    });
    const { content } = await openPopover();
    const input = content.querySelector<HTMLInputElement>(
      'input[name="width"]',
    )!;
    await setInputValue(input, '960');
    await act(async () => {
      root!.render(renderStatic({ width: 1280, height: 720, zoom: 100 }));
    });
    expect(
      document.querySelector<HTMLInputElement>(
        '[data-slot="popover-content"] input[name="width"]',
      )!.value,
    ).toBe('1280');

    await act(async () => root!.unmount());
    root = undefined;
    container?.remove();
    await mountViewport({
      fixed: { width: 390, height: 844, zoom: 'fit' },
      label: '390 × 844 · 100%',
    });
    const mobilePopover = await openPopover();
    const mobileInput = mobilePopover.content.querySelector<HTMLInputElement>(
      'input[name="width"]',
    )!;
    await setInputValue(mobileInput, '960');
    await act(async () => {
      root!.render(renderStatic({ width: 390, height: 844, zoom: 'fit' }));
    });
    expect(
      document.querySelector<HTMLInputElement>(
        '[data-slot="popover-content"] input[name="width"]',
      )!.value,
    ).toBe('960');
  });

  it('submits the default height and custom preset in adaptive mode', async () => {
    const onChange = vi.fn();
    await mountViewport({ onChange });
    const { content } = await openPopover();
    const input = content.querySelector<HTMLInputElement>(
      'input[name="width"]',
    )!;
    await setInputValue(input, '960');
    await act(async () => {
      input.form!.dispatchEvent(
        new Event('submit', { bubbles: true, cancelable: true }),
      );
    });
    expect(onChange).toHaveBeenLastCalledWith({
      width: 960,
      height: 900,
      zoom: 'fit',
    });
    await act(async () => {
      buttonByText(content, '1440 px')!.click();
    });
    expect(onChange).toHaveBeenLastCalledWith({
      width: 1440,
      height: 900,
      zoom: 'fit',
    });
  });

  it('includes the dimensions in the trigger accessible name', async () => {
    await mountViewport({
      fixed: { width: 1280, height: 720, zoom: 100 },
      label: '1280 × 720 · 100%',
    });
    const trigger = container!.querySelector<HTMLButtonElement>(
      '[data-slot="popover-trigger"]',
    )!;
    expect(trigger.getAttribute('aria-label')).toBe(
      'Viewport: 1280 × 720 · 100%',
    );
    expect(trigger.getAttribute('aria-description')).toBeNull();
  });

  it('falls back to the plain Viewport name without dimensions', async () => {
    await mountViewport({});
    const trigger = container!.querySelector<HTMLButtonElement>(
      '[data-slot="popover-trigger"]',
    )!;
    expect(trigger.getAttribute('aria-label')).toBe('Viewport');
  });
});
