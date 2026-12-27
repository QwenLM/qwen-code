// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import postcss from 'postcss';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { formatTimeSpan, SvgLineChart } from './SvgLineChart';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

let container: HTMLDivElement | null = null;
let root: Root | null = null;

function render(ui: React.ReactElement) {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => root!.render(ui));
  return container;
}

function mockSvgRect(svg: SVGSVGElement, width = 300, top = 120) {
  svg.getBoundingClientRect = () =>
    ({
      left: 0,
      top,
      right: width,
      bottom: top + 140,
      width,
      height: 140,
      x: 0,
      y: top,
      toJSON: () => ({}),
    }) as DOMRect;
}

function pointerEvent(
  type: string,
  opts: {
    pointerType?: string;
    pointerId?: number;
    isPrimary?: boolean;
    clientX?: number;
    clientY?: number;
  } = {},
): Event {
  const {
    pointerType = 'mouse',
    pointerId = 1,
    isPrimary = true,
    clientX = 0,
    clientY = 0,
  } = opts;
  const ev = new MouseEvent(type, {
    bubbles: true,
    cancelable: true,
    clientX,
    clientY,
  });
  Object.defineProperty(ev, 'pointerType', { value: pointerType });
  Object.defineProperty(ev, 'pointerId', { value: pointerId });
  Object.defineProperty(ev, 'isPrimary', { value: isPrimary });
  return ev;
}

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  container = null;
  root = null;
});

describe('formatTimeSpan', () => {
  it('formats compact durations across ms, seconds, minutes, hours, and days', () => {
    expect(formatTimeSpan(0)).toBe('');
    expect(formatTimeSpan(-100)).toBe('');
    expect(formatTimeSpan(Number.NaN)).toBe('');
    expect(formatTimeSpan(500)).toBe('500ms');
    expect(formatTimeSpan(45_000)).toBe('45s');
    expect(formatTimeSpan(90_000)).toBe('1m 30s');
    expect(formatTimeSpan(15 * 60_000)).toBe('15m');
    expect(formatTimeSpan(2 * 3_600_000)).toBe('2h');
    expect(formatTimeSpan(2 * 3_600_000 + 15 * 60_000)).toBe('2h 15m');
    expect(formatTimeSpan(30 * 3_600_000)).toBe('1d 6h');
    expect(formatTimeSpan(7 * 86_400_000)).toBe('7d');
  });
});

describe('SvgLineChart', () => {
  it('renders a polyline path, current value, peak, and end dot for a populated series', () => {
    const el = render(
      <SvgLineChart
        series={[
          { label: 'RSS', values: [10, 20, 15, 30], color: 'var(--primary)' },
        ]}
        format={(v) => `${v}mb`}
      />,
    );
    const paths = el.querySelectorAll('path');
    expect(paths.length).toBe(1);
    const d = paths[0].getAttribute('d') ?? '';
    expect(d.startsWith('M')).toBe(true); // moveto on the first point
    expect(d).toContain('L'); // lineto for the rest
    // legend shows the latest value and the peak
    expect(el.textContent).toContain('30mb');
    expect(el.textContent).toContain('peak 30mb');
    // one current-value dot on the last point
    expect(el.querySelectorAll('circle').length).toBe(1);
    // no x-axis ticks when timestamps are omitted
    expect(el.querySelector('[data-chart-time-axis]')).toBeNull();
  });

  it('draws multiple series sharing one axis', () => {
    const el = render(
      <SvgLineChart
        series={[
          { label: 'in', values: [0, 100], color: 'var(--a)' },
          { label: 'out', values: [0, 20], color: 'var(--b)' },
        ]}
      />,
    );
    expect(el.querySelectorAll('path').length).toBe(2);
    expect(el.querySelectorAll('circle').length).toBe(2);
    expect(el.textContent).toContain('in');
    expect(el.textContent).toContain('out');
  });

  it('renders no line and no peak for an empty series', () => {
    const el = render(
      <SvgLineChart series={[{ label: 'x', values: [], color: 'var(--a)' }]} />,
    );
    expect(el.querySelector('path')?.getAttribute('d')).toBe('');
    expect(el.querySelectorAll('circle').length).toBe(0);
    expect(el.textContent).not.toContain('peak');
    expect(el.querySelector('[data-chart-time-axis]')).toBeNull();
  });

  it('places a single-point series mid-width so its dot still renders', () => {
    const el = render(
      <SvgLineChart
        series={[{ label: 'x', values: [42], color: 'var(--a)' }]}
      />,
    );
    // one moveto point, no line segment, but a visible dot
    const d = el.querySelector('path')?.getAttribute('d') ?? '';
    expect(d.startsWith('M')).toBe(true);
    expect(d).not.toContain('L');
    expect(el.querySelectorAll('circle').length).toBe(1);
  });

  it('renders start/end x-axis time ticks with span for multi-point series and avoids duplication on a single point', () => {
    const t0 = Date.UTC(2026, 11, 10, 10, 0, 0);
    const fmt = (ms: number) => new Date(ms).toISOString().slice(11, 19); // HH:MM:SS UTC
    const el = render(
      <SvgLineChart
        series={[{ label: 'req', values: [1, 5, 9], color: 'var(--a)' }]}
        timestamps={[t0, t0 + 7 * 60_000, t0 + 15 * 60_000]}
        formatTime={fmt}
      />,
    );
    const axis = el.querySelector('[data-chart-time-axis]')!;
    expect(axis).not.toBeNull();
    expect(axis.textContent).toContain('10:00:00');
    expect(axis.textContent).toContain('15m');
    expect(axis.textContent).toContain('10:15:00');

    // Single-point chart shows the timestamp once with no redundant end tick or span.
    act(() => {
      root!.render(
        <SvgLineChart
          series={[{ label: 'req', values: [5], color: 'var(--a)' }]}
          timestamps={[t0]}
          formatTime={fmt}
        />,
      );
    });
    const singleAxis = el.querySelector('[data-chart-time-axis]')!;
    expect(singleAxis.querySelectorAll('span')).toHaveLength(1);
    expect(singleAxis.textContent).toBe('10:00:00');
  });

  it('tracks mouse pointermove and clears on mouse pointerleave in standalone mode', () => {
    const t0 = Date.UTC(2026, 11, 10, 10, 0, 0);
    const el = render(
      <SvgLineChart
        series={[{ label: 'RSS', values: [10, 25, 40], color: 'var(--a)' }]}
        timestamps={[t0, t0 + 30_000, t0 + 60_000]}
        format={(v) => `${v}mb`}
      />,
    );
    const svg = el.querySelector<SVGSVGElement>('svg[role="img"]')!;
    mockSvgRect(svg, 300);

    // At rest: latest value (40mb), no cursor line or tooltip.
    expect(
      el.querySelector('[data-chart-value-mode="latest"]')?.textContent,
    ).toBe('40mb');
    expect(el.querySelector('[role="tooltip"]')).toBeNull();
    expect(el.querySelector('[data-chart-cursor]')).toBeNull();

    // Hover midpoint (index 1 -> 25mb): tooltip reads the hovered bucket while
    // standalone mode preserves the stable latest readout in the legend.
    act(() => {
      svg.dispatchEvent(
        pointerEvent('pointermove', { pointerType: 'mouse', clientX: 150 }),
      );
    });
    expect(el.querySelector('[data-chart-cursor]')).not.toBeNull();
    expect(el.querySelector('[role="tooltip"]')?.textContent).toContain('25mb');
    expect(
      el.querySelector('[data-chart-value-mode="latest"]')?.textContent,
    ).toBe('40mb');
    expect(el.querySelector('[data-chart-value-mode="active"]')).toBeNull();

    // Leaving with mouse clears the readout back to latest (40mb). React
    // synthesizes `onPointerLeave` from bubbling `pointerout`.
    act(() => {
      svg.dispatchEvent(pointerEvent('pointerout', { pointerType: 'mouse' }));
    });
    expect(el.querySelector('[role="tooltip"]')).toBeNull();
    expect(el.querySelector('[data-chart-cursor]')).toBeNull();
    expect(
      el.querySelector('[data-chart-value-mode="latest"]')?.textContent,
    ).toBe('40mb');
  });

  it('pins on touch tap, ignores touch pointerleave and scroll drags, and unlocks on re-tap, outside tap, or Escape', () => {
    const t0 = Date.UTC(2026, 11, 10, 10, 0, 0);
    const el = render(
      <div>
        <button type="button" data-outside="">
          Outside
        </button>
        <SvgLineChart
          series={[{ label: 'CPU', values: [10, 80, 30], color: 'var(--a)' }]}
          timestamps={[t0, t0 + 20_000, t0 + 40_000]}
          format={(v) => `${v}%`}
        />
      </div>,
    );
    const svg = el.querySelector<SVGSVGElement>('svg[role="img"]')!;
    const outside = el.querySelector<HTMLButtonElement>('[data-outside]')!;
    mockSvgRect(svg, 300);

    // A vertical touch scroll gesture must NOT pin a point.
    act(() => {
      svg.dispatchEvent(
        pointerEvent('pointerdown', {
          pointerType: 'touch',
          pointerId: 2,
          clientX: 150,
          clientY: 160,
        }),
      );
      svg.dispatchEvent(
        pointerEvent('pointermove', {
          pointerType: 'touch',
          pointerId: 2,
          clientX: 152,
          clientY: 205,
        }),
      );
      svg.dispatchEvent(
        pointerEvent('pointerup', {
          pointerType: 'touch',
          pointerId: 2,
          clientX: 152,
          clientY: 205,
        }),
      );
    });
    expect(el.querySelector('[role="tooltip"]')).toBeNull();
    expect(el.querySelector('[data-chart-pinned="true"]')).toBeNull();

    // A touch tap pins bucket 1 (80%) and survives the lift pointerout/leave.
    const tapAt = (clientX: number, pointerId: number) => {
      act(() => {
        svg.dispatchEvent(
          pointerEvent('pointerdown', {
            pointerType: 'touch',
            pointerId,
            clientX,
            clientY: 160,
          }),
        );
        svg.dispatchEvent(
          pointerEvent('pointerup', {
            pointerType: 'touch',
            pointerId,
            clientX,
            clientY: 161,
          }),
        );
        svg.dispatchEvent(
          pointerEvent('pointerout', { pointerType: 'touch', pointerId }),
        );
      });
    };

    tapAt(150, 3);
    expect(el.querySelector('[data-chart-pinned="true"]')).not.toBeNull();
    expect(el.querySelector('[role="tooltip"]')?.textContent).toContain('80%');
    expect(
      el.querySelector('[data-chart-value-mode="latest"]')?.textContent,
    ).toBe('30%');

    // A stray mouse pointerout while touch-pinned does not clear the lock,
    // whereas an active mouse hover takes over and mouse leave then clears.
    act(() => {
      svg.dispatchEvent(pointerEvent('pointerout', { pointerType: 'mouse' }));
    });
    expect(el.querySelector('[data-chart-pinned="true"]')).not.toBeNull();

    // Re-tapping the same bucket unlocks it.
    tapAt(150, 4);
    expect(el.querySelector('[role="tooltip"]')).toBeNull();
    expect(el.querySelector('[data-chart-pinned="true"]')).toBeNull();

    // Pin again, then verify mouse hover seamlessly takes over and leaves cleanly.
    tapAt(150, 41);
    expect(el.querySelector('[data-chart-pinned="true"]')).not.toBeNull();
    act(() => {
      svg.dispatchEvent(
        pointerEvent('pointermove', { pointerType: 'mouse', clientX: 0 }),
      );
    });
    expect(el.querySelector('[data-chart-pinned="true"]')).toBeNull();
    expect(el.querySelector('[role="tooltip"]')?.textContent).toContain('10%');
    act(() => {
      svg.dispatchEvent(pointerEvent('pointerout', { pointerType: 'mouse' }));
    });
    expect(el.querySelector('[role="tooltip"]')).toBeNull();

    // Pin again, then verify a drag starting inside the chart that ends with a
    // stray outside click does NOT unlock, nor does an outside vertical scroll;
    // an intentional outside tap DOES unlock.
    tapAt(0, 5);
    expect(el.querySelector('[role="tooltip"]')?.textContent).toContain('10%');

    act(() => {
      svg.dispatchEvent(
        pointerEvent('pointerdown', {
          pointerType: 'touch',
          pointerId: 51,
          clientX: 40,
          clientY: 160,
        }),
      );
      outside.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(el.querySelector('[data-chart-pinned="true"]')).not.toBeNull();

    act(() => {
      outside.dispatchEvent(
        pointerEvent('pointerdown', {
          pointerType: 'touch',
          pointerId: 6,
          clientX: 20,
          clientY: 20,
        }),
      );
      outside.dispatchEvent(
        pointerEvent('pointermove', {
          pointerType: 'touch',
          pointerId: 6,
          clientX: 20,
          clientY: 65,
        }),
      );
      outside.dispatchEvent(
        pointerEvent('pointerup', {
          pointerType: 'touch',
          pointerId: 6,
          clientX: 20,
          clientY: 65,
        }),
      );
    });
    expect(el.querySelector('[data-chart-pinned="true"]')).not.toBeNull();

    act(() => {
      outside.dispatchEvent(
        pointerEvent('pointerdown', {
          pointerType: 'touch',
          pointerId: 7,
          clientX: 20,
          clientY: 20,
        }),
      );
      outside.dispatchEvent(
        pointerEvent('pointerup', {
          pointerType: 'touch',
          pointerId: 7,
          clientX: 20,
          clientY: 21,
        }),
      );
    });
    expect(el.querySelector('[role="tooltip"]')).toBeNull();

    // Pin again, then unlock via Escape.
    tapAt(300, 8);
    expect(el.querySelector('[role="tooltip"]')?.textContent).toContain('30%');
    act(() => {
      document.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
      );
    });
    expect(el.querySelector('[role="tooltip"]')).toBeNull();
  });

  it('supports controlled syncedIndex with suppressed tooltip for peer charts', () => {
    const onChange = vi.fn();
    const el = render(
      <SvgLineChart
        series={[{ label: 'Lag', values: [5, 220, 12], color: 'var(--a)' }]}
        format={(v) => `${v}ms`}
        syncedIndex={1}
        showTooltip={false}
        onActiveIndexChange={onChange}
      />,
    );
    // Peer chart renders vertical cursor, highlighted dot, and active legend
    // value, without popping up a competing floating tooltip.
    expect(el.querySelector('[data-chart-cursor]')).not.toBeNull();
    expect(el.querySelectorAll('[data-chart-active-dot]')).toHaveLength(1);
    expect(
      el.querySelector('[data-chart-value-mode="active"]')?.textContent,
    ).toBe('220ms');
    expect(el.querySelector('[role="tooltip"]')).toBeNull();

    const svg = el.querySelector<SVGSVGElement>('svg[role="img"]')!;
    mockSvgRect(svg, 300);
    act(() => {
      svg.dispatchEvent(
        pointerEvent('pointermove', { pointerType: 'mouse', clientX: 0 }),
      );
    });
    expect(onChange).toHaveBeenCalledWith(0, 'hover');
  });

  it('flips tooltip below the plot when a sticky header sits directly above it and updates on scroll', () => {
    const el = render(
      <div>
        <div data-chart-sticky-header="" />
        <SvgLineChart
          series={[{ label: 'RSS', values: [10, 30], color: 'var(--a)' }]}
          format={(v) => `${v}mb`}
        />
      </div>,
    );
    const sticky = el.querySelector<HTMLDivElement>(
      '[data-chart-sticky-header]',
    )!;
    const svg = el.querySelector<SVGSVGElement>('svg[role="img"]')!;
    sticky.getBoundingClientRect = () =>
      ({
        left: 0,
        top: 60,
        right: 300,
        bottom: 100,
        width: 300,
        height: 40,
        x: 0,
        y: 60,
        toJSON: () => ({}),
      }) as DOMRect;
    // Plot sits 40px below the sticky bar (< 112px clearance) -> flips below.
    mockSvgRect(svg, 300, 140);
    act(() => {
      svg.dispatchEvent(
        pointerEvent('pointermove', { pointerType: 'mouse', clientX: 150 }),
      );
    });
    expect(
      el.querySelector('[role="tooltip"]')?.getAttribute('data-tooltip-below'),
    ).toBe('true');

    // Scrolling the plot 240px below the sticky bar (>= 112px clearance) flips
    // it upward without requiring a new pointer event, and a bubbling document
    // scroll measures placement once (no duplicate window scroll listener).
    mockSvgRect(svg, 300, 340);
    const rectSpy = vi.spyOn(svg, 'getBoundingClientRect');
    act(() => {
      document.dispatchEvent(new Event('scroll', { bubbles: true }));
    });
    expect(
      el.querySelector('[role="tooltip"]')?.getAttribute('data-tooltip-below'),
    ).toBe('false');
    expect(rectSpy).toHaveBeenCalledTimes(1);
    rectSpy.mockRestore();

    // Resizing the viewport so the plot sits back within 112px of the sticky
    // bar re-evaluates placement and flips it below again.
    mockSvgRect(svg, 300, 150);
    act(() => {
      window.dispatchEvent(new Event('resize'));
    });
    expect(
      el.querySelector('[role="tooltip"]')?.getAttribute('data-tooltip-below'),
    ).toBe('true');
  });

  it('inverts the SVG PAD inset so tapping edge dots on a 180-bucket window lands on the exact bucket', () => {
    const values = Array.from({ length: 180 }, (_, i) => i + 1);
    const el = render(
      <SvgLineChart series={[{ label: 'Lag', values, color: 'var(--a)' }]} />,
    );
    const svg = el.querySelector<SVGSVGElement>('svg[role="img"]')!;
    mockSvgRect(svg, 300);

    // Rendered oldest dot sits at x = 3 / 320 * 300; newest at 317 / 320 * 300.
    const oldestX = (3 / 320) * 300;
    const newestX = (317 / 320) * 300;

    act(() => {
      svg.dispatchEvent(
        pointerEvent('pointerdown', {
          pointerType: 'touch',
          pointerId: 120,
          clientX: oldestX,
          clientY: 160,
        }),
      );
      svg.dispatchEvent(
        pointerEvent('pointerup', {
          pointerType: 'touch',
          pointerId: 120,
          clientX: oldestX,
          clientY: 160,
        }),
      );
    });
    expect(el.querySelector('[data-chart-active-index="0"]')).not.toBeNull();

    act(() => {
      svg.dispatchEvent(
        pointerEvent('pointerdown', {
          pointerType: 'touch',
          pointerId: 121,
          clientX: newestX,
          clientY: 160,
        }),
      );
      svg.dispatchEvent(
        pointerEvent('pointerup', {
          pointerType: 'touch',
          pointerId: 121,
          clientX: newestX,
          clientY: 160,
        }),
      );
    });
    expect(el.querySelector('[data-chart-active-index="179"]')).not.toBeNull();
  });

  it('ignores multi-touch gestures so pinch-zoom never pins or dismisses a chart readout', () => {
    const el = render(
      <div>
        <button type="button" data-outside="">
          Outside
        </button>
        <SvgLineChart
          series={[{ label: 'CPU', values: [10, 50, 90], color: 'var(--a)' }]}
          format={(v) => `${v}%`}
        />
      </div>,
    );
    const svg = el.querySelector<SVGSVGElement>('svg[role="img"]')!;
    const outside = el.querySelector<HTMLButtonElement>('[data-outside]')!;
    mockSvgRect(svg, 300);

    // Multi-touch on the chart must not pin.
    act(() => {
      svg.dispatchEvent(
        pointerEvent('pointerdown', {
          pointerType: 'touch',
          pointerId: 101,
          isPrimary: true,
          clientX: 100,
          clientY: 160,
        }),
      );
      svg.dispatchEvent(
        pointerEvent('pointerdown', {
          pointerType: 'touch',
          pointerId: 102,
          isPrimary: false,
          clientX: 200,
          clientY: 160,
        }),
      );
      svg.dispatchEvent(
        pointerEvent('pointerup', {
          pointerType: 'touch',
          pointerId: 102,
          isPrimary: false,
          clientX: 200,
          clientY: 160,
        }),
      );
      svg.dispatchEvent(
        pointerEvent('pointerup', {
          pointerType: 'touch',
          pointerId: 101,
          isPrimary: true,
          clientX: 100,
          clientY: 160,
        }),
      );
    });
    expect(el.querySelector('[data-chart-pinned="true"]')).toBeNull();
    expect(el.querySelector('[role="tooltip"]')).toBeNull();

    // Single-finger tap pins normally, then an outside multi-touch gesture must
    // NOT dismiss the pin.
    act(() => {
      svg.dispatchEvent(
        pointerEvent('pointerdown', {
          pointerType: 'touch',
          pointerId: 103,
          isPrimary: true,
          clientX: 150,
          clientY: 160,
        }),
      );
      svg.dispatchEvent(
        pointerEvent('pointerup', {
          pointerType: 'touch',
          pointerId: 103,
          isPrimary: true,
          clientX: 150,
          clientY: 160,
        }),
      );
    });
    expect(el.querySelector('[data-chart-pinned="true"]')).not.toBeNull();

    act(() => {
      outside.dispatchEvent(
        pointerEvent('pointerdown', {
          pointerType: 'touch',
          pointerId: 104,
          isPrimary: true,
          clientX: 20,
          clientY: 20,
        }),
      );
      outside.dispatchEvent(
        pointerEvent('pointerdown', {
          pointerType: 'touch',
          pointerId: 105,
          isPrimary: false,
          clientX: 60,
          clientY: 20,
        }),
      );
      outside.dispatchEvent(
        pointerEvent('pointerup', {
          pointerType: 'touch',
          pointerId: 105,
          isPrimary: false,
          clientX: 60,
          clientY: 20,
        }),
      );
      outside.dispatchEvent(
        pointerEvent('pointerup', {
          pointerType: 'touch',
          pointerId: 104,
          isPrimary: true,
          clientX: 20,
          clientY: 20,
        }),
      );
    });
    expect(el.querySelector('[data-chart-pinned="true"]')).not.toBeNull();
  });

  it('omits non-finite values from active dots, tooltips, and legend readouts', () => {
    const el = render(
      <SvgLineChart
        series={[
          { label: 'A', values: [10, Number.NaN, 30], color: 'var(--a)' },
          { label: 'B', values: [5, 25, 15], color: 'var(--b)' },
        ]}
        syncedIndex={1}
        format={(v) => `${v}ms`}
      />,
    );
    expect(el.querySelectorAll('[data-chart-active-dot]')).toHaveLength(1);
    expect(el.textContent).not.toContain('NaN');
    expect(el.querySelector('[role="tooltip"]')?.textContent).toContain('25ms');
  });

  it('still dismisses on a keyboard-driven outside click after a cancelled scroll that began on the chart', () => {
    const el = render(
      <div>
        <button type="button" data-outside="">
          Outside
        </button>
        <SvgLineChart
          series={[{ label: 'A', values: [1, 5, 9], color: 'var(--a)' }]}
        />
      </div>,
    );
    const svg = el.querySelector<SVGSVGElement>('svg[role="img"]')!;
    const outside = el.querySelector<HTMLButtonElement>('[data-outside]')!;
    mockSvgRect(svg, 300);

    // Pin a bucket.
    act(() => {
      svg.dispatchEvent(
        pointerEvent('pointerdown', {
          pointerType: 'touch',
          pointerId: 31,
          clientX: 150,
          clientY: 160,
        }),
      );
      svg.dispatchEvent(
        pointerEvent('pointerup', {
          pointerType: 'touch',
          pointerId: 31,
          clientX: 150,
          clientY: 160,
        }),
      );
    });
    expect(el.querySelector('[data-chart-pinned="true"]')).not.toBeNull();

    // Scroll starting on the chart: the browser takes over and cancels the
    // pointer, so no click follows this sequence.
    act(() => {
      svg.dispatchEvent(
        pointerEvent('pointerdown', {
          pointerType: 'touch',
          pointerId: 32,
          clientX: 150,
          clientY: 160,
        }),
      );
      svg.dispatchEvent(
        pointerEvent('pointermove', {
          pointerType: 'touch',
          pointerId: 32,
          clientX: 152,
          clientY: 240,
        }),
      );
      svg.dispatchEvent(
        pointerEvent('pointercancel', {
          pointerType: 'touch',
          pointerId: 32,
          clientX: 152,
          clientY: 240,
        }),
      );
    });
    expect(el.querySelector('[data-chart-pinned="true"]')).not.toBeNull();

    // A keyboard-activated outside control produces a click with no preceding
    // pointer events; the aborted scroll must not swallow that dismissal.
    act(() => {
      outside.dispatchEvent(
        new MouseEvent('click', { bubbles: true, cancelable: true }),
      );
    });
    expect(el.querySelector('[data-chart-pinned="true"]')).toBeNull();
    expect(el.querySelector('[role="tooltip"]')).toBeNull();
  });

  it('still dismisses on a keyboard outside click after an outside gesture was cancelled before moving', () => {
    const el = render(
      <div>
        <button type="button" data-outside="">
          Outside
        </button>
        <SvgLineChart
          series={[{ label: 'A', values: [1, 5, 9], color: 'var(--a)' }]}
        />
      </div>,
    );
    const svg = el.querySelector<SVGSVGElement>('svg[role="img"]')!;
    const outside = el.querySelector<HTMLButtonElement>('[data-outside]')!;
    mockSvgRect(svg, 300);
    act(() => {
      svg.dispatchEvent(
        pointerEvent('pointerdown', {
          pointerType: 'touch',
          pointerId: 71,
          clientX: 150,
          clientY: 160,
        }),
      );
      svg.dispatchEvent(
        pointerEvent('pointerup', {
          pointerType: 'touch',
          pointerId: 71,
          clientX: 150,
          clientY: 160,
        }),
      );
    });
    expect(el.querySelector('[data-chart-pinned="true"]')).not.toBeNull();

    // Gesture starts OUTSIDE and is cancelled before any movement.
    act(() => {
      outside.dispatchEvent(
        pointerEvent('pointerdown', {
          pointerType: 'touch',
          pointerId: 72,
          clientX: 20,
          clientY: 20,
        }),
      );
      outside.dispatchEvent(
        pointerEvent('pointercancel', {
          pointerType: 'touch',
          pointerId: 72,
          clientX: 20,
          clientY: 20,
        }),
      );
    });
    expect(el.querySelector('[data-chart-pinned="true"]')).not.toBeNull();

    act(() => {
      outside.dispatchEvent(
        new MouseEvent('click', { bubbles: true, cancelable: true }),
      );
    });
    expect(el.querySelector('[data-chart-pinned="true"]')).toBeNull();
  });

  it('marks Escape as handled so the app-level Escape handler does not also close the panel', () => {
    const el = render(
      <SvgLineChart
        series={[{ label: 'A', values: [1, 5, 9], color: 'var(--a)' }]}
      />,
    );
    const svg = el.querySelector<SVGSVGElement>('svg[role="img"]')!;
    mockSvgRect(svg, 300);
    act(() => {
      svg.dispatchEvent(
        pointerEvent('pointerdown', {
          pointerType: 'touch',
          pointerId: 41,
          clientX: 150,
          clientY: 160,
        }),
      );
      svg.dispatchEvent(
        pointerEvent('pointerup', {
          pointerType: 'touch',
          pointerId: 41,
          clientX: 150,
          clientY: 160,
        }),
      );
    });
    expect(el.querySelector('[data-chart-pinned="true"]')).not.toBeNull();

    // Mirror App.tsx's window predicate: it bails only on defaultPrevented.
    let appClosedPanel = false;
    const appHandler = (e: KeyboardEvent) => {
      if (e.defaultPrevented) return;
      if (e.key === 'Escape') appClosedPanel = true;
    };
    window.addEventListener('keydown', appHandler);
    const esc = new KeyboardEvent('keydown', {
      key: 'Escape',
      bubbles: true,
      cancelable: true,
    });
    try {
      act(() => {
        document.dispatchEvent(esc);
      });
      expect(esc.defaultPrevented).toBe(true);
      expect(appClosedPanel).toBe(false);
      expect(el.querySelector('[data-chart-pinned="true"]')).toBeNull();
    } finally {
      window.removeEventListener('keydown', appHandler);
    }
  });

  it('leaves IME-owned Escape keys alone so composing input neither unlocks the pin nor is marked handled', () => {
    const el = render(
      <SvgLineChart
        series={[{ label: 'A', values: [1, 5, 9], color: 'var(--a)' }]}
      />,
    );
    const svg = el.querySelector<SVGSVGElement>('svg[role="img"]')!;
    mockSvgRect(svg, 300);
    act(() => {
      svg.dispatchEvent(
        pointerEvent('pointerdown', {
          pointerType: 'touch',
          pointerId: 42,
          clientX: 150,
          clientY: 160,
        }),
      );
      svg.dispatchEvent(
        pointerEvent('pointerup', {
          pointerType: 'touch',
          pointerId: 42,
          clientX: 150,
          clientY: 160,
        }),
      );
    });
    expect(el.querySelector('[data-chart-pinned="true"]')).not.toBeNull();

    // An Escape still owned by an active IME composition must pass through:
    // the pin stays locked and the event is not marked defaultPrevented (so
    // the IME, not the chart, consumes it).
    const composingEsc = new KeyboardEvent('keydown', {
      key: 'Escape',
      bubbles: true,
      cancelable: true,
      isComposing: true,
    });
    act(() => {
      document.dispatchEvent(composingEsc);
    });
    expect(composingEsc.defaultPrevented).toBe(false);
    expect(el.querySelector('[data-chart-pinned="true"]')).not.toBeNull();

    // keyCode 229 (IME-processed) is likewise left alone.
    const imeEsc = new KeyboardEvent('keydown', {
      key: 'Escape',
      bubbles: true,
      cancelable: true,
      keyCode: 229,
    });
    act(() => {
      document.dispatchEvent(imeEsc);
    });
    expect(imeEsc.defaultPrevented).toBe(false);
    expect(el.querySelector('[data-chart-pinned="true"]')).not.toBeNull();

    // A normal Escape afterwards still unlocks.
    act(() => {
      document.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'Escape',
          bubbles: true,
          cancelable: true,
        }),
      );
    });
    expect(el.querySelector('[data-chart-pinned="true"]')).toBeNull();
  });

  it('notifies the parent once per bucket, not on every mouse event inside it', () => {
    const onChange = vi.fn();
    const el = render(
      <SvgLineChart
        series={[{ label: 'A', values: [1, 5, 9, 13], color: 'var(--a)' }]}
        syncedIndex={null}
        onActiveIndexChange={onChange}
      />,
    );
    const svg = el.querySelector<SVGSVGElement>('svg[role="img"]')!;
    mockSvgRect(svg, 300);
    const move = (clientX: number) =>
      act(() => {
        svg.dispatchEvent(
          pointerEvent('pointermove', { pointerType: 'mouse', clientX }),
        );
      });
    // Three events inside bucket 1 (clientX 100..140 of 300 with 4 buckets).
    move(100);
    move(110);
    move(140);
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange).toHaveBeenLastCalledWith(1, 'hover');
    // Crossing into bucket 2 notifies again.
    move(200);
    expect(onChange).toHaveBeenCalledTimes(2);
    expect(onChange).toHaveBeenLastCalledWith(2, 'hover');
  });

  it('centres the readout on the cursor and clamps wide tooltips inside both plot edges', () => {
    const el = render(
      <SvgLineChart
        series={[{ label: 'A', values: [1, 5, 9, 13, 17], color: 'var(--a)' }]}
      />,
    );
    const svg = el.querySelector<SVGSVGElement>('svg[role="img"]')!;
    mockSvgRect(svg, 300);
    // Bucket 1 of 5 -> 25% along the plot (unmeasured jsdom width = 0 -> shift 0).
    act(() => {
      svg.dispatchEvent(
        pointerEvent('pointermove', { pointerType: 'mouse', clientX: 75 }),
      );
    });
    const tip = el.querySelector<HTMLElement>('[role="tooltip"]')!;
    expect(tip.style.left).toBe('25%');
    expect(tip.style.transform).toContain('translateX(-50%)');
    expect(tip.style.transform).not.toContain('translateX(-25%)');

    // Non-degenerate layout measurement: a 160px tooltip (half=80px) on a
    // 300px plot clamps +80px at bucket 0, 0px at bucket 2, and -80px at bucket 4.
    tip.getBoundingClientRect = () =>
      ({
        left: 0,
        top: 0,
        right: 160,
        bottom: 40,
        width: 160,
        height: 40,
        x: 0,
        y: 0,
        toJSON: () => ({}),
      }) as DOMRect;
    act(() => {
      svg.dispatchEvent(
        pointerEvent('pointermove', { pointerType: 'mouse', clientX: 0 }),
      );
    });
    expect(tip.style.left).toBe('0%');
    expect(tip.style.transform).toBe('translateX(-50%) translateX(80px)');

    act(() => {
      svg.dispatchEvent(
        pointerEvent('pointermove', { pointerType: 'mouse', clientX: 150 }),
      );
    });
    expect(tip.style.left).toBe('50%');
    expect(tip.style.transform).toBe('translateX(-50%) translateX(0px)');

    act(() => {
      svg.dispatchEvent(
        pointerEvent('pointermove', { pointerType: 'mouse', clientX: 300 }),
      );
    });
    expect(tip.style.left).toBe('100%');
    expect(tip.style.transform).toBe('translateX(-50%) translateX(-80px)');

    // If the series grows while bucket 1 is pinned at the right edge (100%),
    // its horizontal position shifts to 50% and the edge nudge recomputes to 0.
    act(() => {
      root!.render(
        <SvgLineChart
          series={[{ label: 'A', values: [1, 5], color: 'var(--a)' }]}
          syncedIndex={1}
          syncedPinned={true}
        />,
      );
    });
    const tipPinned = el.querySelector<HTMLElement>('[role="tooltip"]')!;
    tipPinned.getBoundingClientRect = () =>
      ({
        left: 0,
        top: 0,
        right: 160,
        bottom: 40,
        width: 160,
        height: 40,
        x: 0,
        y: 0,
        toJSON: () => ({}),
      }) as DOMRect;
    act(() => {
      window.dispatchEvent(new Event('resize'));
    });
    expect(tipPinned.style.left).toBe('100%');
    expect(tipPinned.style.transform).toBe(
      'translateX(-50%) translateX(-80px)',
    );
    act(() => {
      root!.render(
        <SvgLineChart
          series={[{ label: 'A', values: [1, 5, 9], color: 'var(--a)' }]}
          syncedIndex={1}
          syncedPinned={true}
        />,
      );
    });
    expect(tipPinned.style.left).toBe('50%');
    expect(tipPinned.style.transform).toBe('translateX(-50%) translateX(0px)');
  });

  it('allows mouse hover on the previously hovered bucket to take over after a controlled touch pin', () => {
    const onChange = vi.fn();
    const el = render(
      <SvgLineChart
        series={[{ label: 'A', values: [1, 5, 9], color: 'var(--a)' }]}
        syncedIndex={1}
        syncedPinned={false}
        onActiveIndexChange={onChange}
      />,
    );
    const svg = el.querySelector<SVGSVGElement>('svg[role="img"]')!;
    mockSvgRect(svg, 300);

    // Mouse hovers bucket 1 (sets lastHoverIdxRef = 1).
    act(() => {
      svg.dispatchEvent(
        pointerEvent('pointermove', {
          pointerType: 'mouse',
          clientX: 150,
          clientY: 160,
        }),
      );
    });
    expect(onChange).toHaveBeenCalledTimes(1);

    // Another chart pins bucket 1 (syncedPinned flips true while mouse did not
    // clear on leave).
    act(() => {
      root!.render(
        <SvgLineChart
          series={[{ label: 'A', values: [1, 5, 9], color: 'var(--a)' }]}
          syncedIndex={1}
          syncedPinned={true}
          onActiveIndexChange={onChange}
        />,
      );
    });
    act(() => {
      svg.dispatchEvent(pointerEvent('pointerout', { pointerType: 'mouse' }));
    });

    // Moving the mouse back onto bucket 1 must still notify hover takeover.
    act(() => {
      svg.dispatchEvent(
        pointerEvent('pointermove', {
          pointerType: 'mouse',
          clientX: 150,
          clientY: 160,
        }),
      );
    });
    expect(onChange).toHaveBeenCalledTimes(2);
    expect(onChange).toHaveBeenLastCalledWith(1, 'hover');
  });

  it('clears click suppression on the next task after an inside drag ending without click', async () => {
    const el = render(
      <div>
        <button type="button" data-outside="">
          Outside
        </button>
        <SvgLineChart
          series={[{ label: 'A', values: [1, 5, 9], color: 'var(--a)' }]}
        />
      </div>,
    );
    const svg = el.querySelector<SVGSVGElement>('svg[role="img"]')!;
    const outside = el.querySelector<HTMLButtonElement>('[data-outside]')!;
    mockSvgRect(svg, 300);

    // Pin a bucket.
    act(() => {
      svg.dispatchEvent(
        pointerEvent('pointerdown', {
          pointerType: 'touch',
          pointerId: 81,
          clientX: 150,
          clientY: 160,
        }),
      );
      svg.dispatchEvent(
        pointerEvent('pointerup', {
          pointerType: 'touch',
          pointerId: 81,
          clientX: 150,
          clientY: 160,
        }),
      );
    });
    expect(el.querySelector('[data-chart-pinned="true"]')).not.toBeNull();

    // Horizontal drag starting inside (>10px) ends with pointerup, no
    // pointercancel, and no click.
    act(() => {
      svg.dispatchEvent(
        pointerEvent('pointerdown', {
          pointerType: 'touch',
          pointerId: 82,
          clientX: 120,
          clientY: 160,
        }),
      );
      svg.dispatchEvent(
        pointerEvent('pointermove', {
          pointerType: 'touch',
          pointerId: 82,
          clientX: 180,
          clientY: 160,
        }),
      );
      svg.dispatchEvent(
        pointerEvent('pointerup', {
          pointerType: 'touch',
          pointerId: 82,
          clientX: 180,
          clientY: 160,
        }),
      );
    });
    expect(el.querySelector('[data-chart-pinned="true"]')).not.toBeNull();

    // Wait one task so the unconsumed pointer-gesture suppression resets.
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });

    // A keyboard-driven outside click (no preceding pointerdown) now dismisses.
    act(() => {
      outside.dispatchEvent(
        new MouseEvent('click', { bubbles: true, cancelable: true }),
      );
    });
    expect(el.querySelector('[data-chart-pinned="true"]')).toBeNull();
    expect(el.querySelector('[role="tooltip"]')).toBeNull();
  });

  it('rejects a multi-touch pinch spanning two sibling charts without blocking the next single-finger tap', () => {
    const el = render(
      <div>
        <SvgLineChart
          series={[{ label: 'A', values: [1, 5, 9], color: 'var(--a)' }]}
        />
        <SvgLineChart
          series={[{ label: 'B', values: [2, 6, 10], color: 'var(--b)' }]}
        />
      </div>,
    );
    const svgs = Array.from(
      el.querySelectorAll<SVGSVGElement>('svg[role="img"]'),
    );
    expect(svgs).toHaveLength(2);
    for (const svg of svgs) mockSvgRect(svg, 300);

    // Primary finger lands on chart A, second finger lands on chart B.
    act(() => {
      svgs[0]!.dispatchEvent(
        pointerEvent('pointerdown', {
          pointerType: 'touch',
          pointerId: 91,
          isPrimary: true,
          clientX: 100,
          clientY: 160,
        }),
      );
      svgs[1]!.dispatchEvent(
        pointerEvent('pointerdown', {
          pointerType: 'touch',
          pointerId: 92,
          isPrimary: false,
          clientX: 200,
          clientY: 220,
        }),
      );
      svgs[1]!.dispatchEvent(
        pointerEvent('pointerup', {
          pointerType: 'touch',
          pointerId: 92,
          isPrimary: false,
          clientX: 200,
          clientY: 220,
        }),
      );
      svgs[0]!.dispatchEvent(
        pointerEvent('pointerup', {
          pointerType: 'touch',
          pointerId: 91,
          isPrimary: true,
          clientX: 100,
          clientY: 160,
        }),
      );
    });
    expect(el.querySelectorAll('[data-chart-pinned="true"]')).toHaveLength(0);
    expect(el.querySelectorAll('[role="tooltip"]')).toHaveLength(0);

    // A subsequent single-finger tap on chart A still pins cleanly.
    act(() => {
      svgs[0]!.dispatchEvent(
        pointerEvent('pointerdown', {
          pointerType: 'touch',
          pointerId: 93,
          isPrimary: true,
          clientX: 150,
          clientY: 160,
        }),
      );
      svgs[0]!.dispatchEvent(
        pointerEvent('pointerup', {
          pointerType: 'touch',
          pointerId: 93,
          isPrimary: true,
          clientX: 150,
          clientY: 160,
        }),
      );
    });
    expect(el.querySelectorAll('[data-chart-pinned="true"]')).toHaveLength(1);
  });

  it('evicts a standalone pin when the series shrinks so regrowing data does not resurrect it', () => {
    const el = render(
      <SvgLineChart
        series={[{ label: 'Tokens', values: [10, 20, 30], color: 'var(--a)' }]}
      />,
    );
    const svg = el.querySelector<SVGSVGElement>('svg[role="img"]')!;
    mockSvgRect(svg, 300);

    // Pin the last bucket (index 2).
    act(() => {
      svg.dispatchEvent(
        pointerEvent('pointerdown', {
          pointerType: 'touch',
          pointerId: 95,
          clientX: 300,
          clientY: 160,
        }),
      );
      svg.dispatchEvent(
        pointerEvent('pointerup', {
          pointerType: 'touch',
          pointerId: 95,
          clientX: 300,
          clientY: 160,
        }),
      );
    });
    expect(el.querySelector('[data-chart-pinned="true"]')).not.toBeNull();
    expect(el.querySelector('[role="tooltip"]')?.textContent).toContain('30');

    // Shrink the series to 2 points (index 2 out of range).
    act(() => {
      root!.render(
        <SvgLineChart
          series={[{ label: 'Tokens', values: [10, 20], color: 'var(--a)' }]}
        />,
      );
    });
    expect(el.querySelector('[data-chart-pinned="true"]')).toBeNull();
    expect(el.querySelector('[role="tooltip"]')).toBeNull();

    // Regrow back to 3 points: the evicted pin must NOT silently reappear.
    act(() => {
      root!.render(
        <SvgLineChart
          series={[
            { label: 'Tokens', values: [10, 20, 30], color: 'var(--a)' },
          ]}
        />,
      );
    });
    expect(el.querySelector('[data-chart-pinned="true"]')).toBeNull();
    expect(el.querySelector('[role="tooltip"]')).toBeNull();
  });

  it('pins touch-action: pan-y pinch-zoom, LTR x-axis direction, and tooltip layering in SvgLineChart.module.css', () => {
    const css = readFileSync(
      resolve(__dirname, './SvgLineChart.module.css'),
      'utf8',
    );
    const rootCss = postcss.parse(css);
    const declsFor = (selector: string): Record<string, string> => {
      const out: Record<string, string> = {};
      rootCss.walkRules((rule) => {
        if (!rule.selectors.some((s) => s.trim() === selector)) return;
        rule.walkDecls((d) => {
          out[d.prop] = d.value.trim();
        });
      });
      return out;
    };
    expect(declsFor('.svg')['touch-action']).toBe('pan-y pinch-zoom');
    expect(declsFor('.timeAxis')['direction']).toBe('ltr');
    expect(Number(declsFor('.tooltip')['z-index'])).toBeLessThan(5);
  });
});
