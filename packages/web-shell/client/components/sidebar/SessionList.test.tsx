// @vitest-environment jsdom

import { act, StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import { I18nProvider } from '../../i18n';
import { SessionGroupSection } from './SessionGroupSection';
import { SessionList, sessionMoves } from './SessionList';
import styles from './WebShellSidebar.module.css';

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

it('compares ranks only among surviving rows and skips zero displacement', () => {
  const [a, b, c] = Array.from({ length: 3 }, () =>
    document.createElement('div'),
  );
  const before = new Map([
    [a, 0],
    [b, 34],
  ]);
  const inserted = new Map([
    [c, 0],
    [a, 34],
    [b, 68],
  ]);
  expect(sessionMoves(new Map(), before)).toEqual([]);
  expect(sessionMoves(before, inserted)).toEqual([]);
  expect(sessionMoves(inserted, before)).toEqual([]);
  expect(
    sessionMoves(
      before,
      new Map([
        [b, 34],
        [a, 68],
      ]),
    ),
  ).toEqual([{ row: a, delta: -68, promoted: false }]);
  expect(
    sessionMoves(
      inserted,
      new Map([
        [b, 0],
        [a, 34],
      ]),
    ),
  ).toEqual([{ row: b, delta: 68, promoted: true }]);
});

const animate = vi.fn(() => ({
  cancel: vi.fn(),
  onfinish: null as (() => void) | null,
  oncancel: null as (() => void) | null,
}));
let host: HTMLDivElement;
let unmount: () => void;
function setup(group = false, gap = 34) {
  host = document.createElement('div');
  const shadow = host.attachShadow({ mode: 'open' });
  const root = createRoot(shadow);
  unmount = () => act(() => root.unmount());
  let origin = 120;
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(
    function (this: HTMLElement) {
      const index = this.classList.contains(styles.sessionRow)
        ? Array.from(this.parentElement!.children).indexOf(this)
        : 0;
      return new DOMRect(0, origin + index * gap, 240, gap);
    },
  );
  return (order: string, scope: string | null = 'recent', expanded = true) => {
    origin -= 80;
    const rows = [...order].map((id) => (
      <div
        key={id}
        className={styles.sessionRow}
        data-session-tree-depth={id === 'x' ? 1 : 0}
      >
        {id}
      </div>
    ));
    act(() =>
      root.render(
        <StrictMode>
          <I18nProvider language="en">
            <SessionList scope={scope}>
              {group ? (
                <SessionGroupSection
                  id="group"
                  label="Group"
                  count={rows.length}
                  expanded={expanded}
                  onToggle={() => {}}
                >
                  {rows}
                </SessionGroupSection>
              ) : (
                rows
              )}
            </SessionList>
          </I18nProvider>
        </StrictMode>,
      ),
    );
  };
}

const original = Object.getOwnPropertyDescriptor(
  HTMLElement.prototype,
  'animate',
);
afterEach(() => {
  unmount?.();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  animate.mockClear();
  if (original)
    Object.defineProperty(HTMLElement.prototype, 'animate', original);
  else Reflect.deleteProperty(HTMLElement.prototype, 'animate');
});

it.each([false, true])(
  'animates once per reorder, cancels on replacement and unmount (group=%s)',
  (group) => {
    Object.defineProperty(HTMLElement.prototype, 'animate', {
      configurable: true,
      value: animate,
    });
    const render = setup(group);
    render('');
    render('abc');
    expect(animate).not.toHaveBeenCalled();
    render('cab');
    expect(animate).toHaveBeenCalledTimes(4);
    expect(animate).toHaveBeenNthCalledWith(
      1,
      [{ transform: 'translateY(68px)' }, { transform: 'none' }],
      expect.objectContaining({ duration: 200 }),
    );
    expect(animate).toHaveBeenNthCalledWith(
      2,
      [
        {
          boxShadow:
            'inset 0 0 0 999px color-mix(in srgb, var(--primary) 10%, transparent)',
        },
        { boxShadow: 'inset 0 0 0 999px transparent' },
      ],
      expect.objectContaining({ duration: 700 }),
    );
    expect(animate).toHaveBeenNthCalledWith(
      3,
      [{ transform: 'translateY(-34px)' }, { transform: 'none' }],
      expect.objectContaining({ duration: 200 }),
    );
    render('cab');
    expect(animate.mock.results[0].value.cancel).not.toHaveBeenCalled();
    render('abc');
    expect(animate).toHaveBeenCalledTimes(8);
    for (const result of animate.mock.results.slice(0, 4))
      expect(result.value.cancel).toHaveBeenCalledOnce();
    unmount();
    for (const result of animate.mock.results)
      expect(result.value.cancel).toHaveBeenCalledOnce();
  },
);

it('resets nested lists on filter, sort, collapse, tree and preview changes', () => {
  Object.defineProperty(HTMLElement.prototype, 'animate', {
    configurable: true,
    value: animate,
  });
  const render = setup(true);
  render('ab');
  render('axb');
  render('abcde');
  render('edcba', 'updated');
  render('abc', null);
  render('bac', null);
  render('abc');
  render('abc', 'recent', false);
  render('bac');
  expect(animate).not.toHaveBeenCalled();
  render('abc');
  expect(animate).toHaveBeenCalledTimes(3);
});

it('clamps long moves to 320px while keeping glide layering and promotion cue', () => {
  Object.defineProperty(HTMLElement.prototype, 'animate', {
    configurable: true,
    value: animate,
  });
  const render = setup(false, 500);
  render('ab');
  render('ba');
  expect(animate).toHaveBeenCalledTimes(3);
  expect(animate).toHaveBeenNthCalledWith(
    1,
    [{ transform: 'translateY(320px)' }, { transform: 'none' }],
    expect.objectContaining({ duration: 200 }),
  );
  expect(animate).toHaveBeenNthCalledWith(
    2,
    [
      {
        boxShadow:
          'inset 0 0 0 999px color-mix(in srgb, var(--primary) 10%, transparent)',
      },
      { boxShadow: 'inset 0 0 0 999px transparent' },
    ],
    expect.objectContaining({ duration: 700 }),
  );
  expect(animate).toHaveBeenNthCalledWith(
    3,
    [{ transform: 'translateY(-320px)' }, { transform: 'none' }],
    expect.objectContaining({ duration: 200 }),
  );
  const rows = Array.from(
    host.shadowRoot!.querySelectorAll<HTMLElement>(`.${styles.sessionRow}`),
  );
  expect(rows.map((row) => row.dataset.sessionReorder)).toEqual([
    'promoted',
    'moving',
  ]);
  for (const result of animate.mock.results) result.value.onfinish?.();
  expect(rows.map((row) => row.dataset.sessionReorder)).toEqual([
    undefined,
    undefined,
  ]);
});

it('marks gliding rows for layering and clears on finish, replacement, and unmount', () => {
  Object.defineProperty(HTMLElement.prototype, 'animate', {
    configurable: true,
    value: animate,
  });
  const render = setup();
  const states = () =>
    Object.fromEntries(
      Array.from(
        host.shadowRoot!.querySelectorAll<HTMLElement>(`.${styles.sessionRow}`),
      ).map((row) => [row.textContent, row.dataset.sessionReorder]),
    );
  render('abc');
  expect(states()).toEqual({ a: undefined, b: undefined, c: undefined });

  render('cab');
  expect(states()).toEqual({ c: 'promoted', a: 'moving', b: 'moving' });
  const firstAnimations = animate.mock.results.map((result) => result.value);
  expect(firstAnimations[0].onfinish).toBeTypeOf('function');

  // Finishing or browser-cancelling a glide clears only its own attribute.
  firstAnimations[0].onfinish?.();
  expect(states()).toEqual({ c: undefined, a: 'moving', b: 'moving' });
  firstAnimations[3].oncancel?.();
  expect(states()).toEqual({ c: undefined, a: 'moving', b: undefined });

  // Replacing mid-flight cancels prior handlers before applying new states.
  const staleFinish = firstAnimations[2].onfinish;
  render('bca');
  expect(firstAnimations[2].onfinish).toBeNull();
  expect(firstAnimations[2].oncancel).toBeNull();
  staleFinish?.();
  expect(states()).toEqual({ b: 'promoted', c: 'moving', a: 'moving' });

  // Finishing every glide returns all rows to neutral state.
  for (const result of animate.mock.results.slice(4)) result.value.onfinish?.();
  expect(states()).toEqual({ b: undefined, c: undefined, a: undefined });

  // Reduced-motion change clears active glide attributes synchronously.
  const media = Object.assign(new EventTarget(), { matches: false });
  vi.stubGlobal(
    'matchMedia',
    vi.fn(() => media),
  );
  render('abc', 'updated');
  render('cab', 'updated');
  expect(states()).toEqual({ c: 'promoted', a: 'moving', b: 'moving' });
  media.matches = true;
  media.dispatchEvent(new Event('change'));
  expect(states()).toEqual({ c: undefined, a: undefined, b: undefined });

  // Unmounting mid-glide clears attributes on detached rows and cancels animations.
  media.matches = false;
  media.dispatchEvent(new Event('change'));
  render('abc', 'created');
  render('cab', 'created');
  const rows = Array.from(
    host.shadowRoot!.querySelectorAll<HTMLElement>(`.${styles.sessionRow}`),
  );
  expect(rows.map((row) => row.dataset.sessionReorder)).toEqual([
    'promoted',
    'moving',
    'moving',
  ]);
  unmount();
  expect(rows.map((row) => row.dataset.sessionReorder)).toEqual([
    undefined,
    undefined,
    undefined,
  ]);
});

it('ignores zero-height hidden measurements until the list becomes visible', () => {
  Object.defineProperty(HTMLElement.prototype, 'animate', {
    configurable: true,
    value: animate,
  });
  let visible = false;
  const hostEl = document.createElement('div');
  const root = createRoot(hostEl.attachShadow({ mode: 'open' }));
  unmount = () => act(() => root.unmount());
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(
    function (this: HTMLElement) {
      if (!visible) return new DOMRect(0, 0, 0, 0);
      const index = this.classList.contains(styles.sessionRow)
        ? Array.from(this.parentElement!.children).indexOf(this)
        : 0;
      return new DOMRect(0, 100 + index * 56, 240, 56);
    },
  );
  const draw = (order: string) => {
    act(() =>
      root.render(
        <StrictMode>
          <SessionList scope="recent">
            {[...order].map((id) => (
              <div
                key={id}
                className={styles.sessionRow}
                data-session-tree-depth={0}
              >
                {id}
              </div>
            ))}
          </SessionList>
        </StrictMode>,
      ),
    );
  };
  // Mounted while mobile drawer is hidden (0px height): must not seed stale 0px coords.
  draw('abcd');
  expect(animate).not.toHaveBeenCalled();

  // Drawer opens: seeds real positions silently with zero spurious animation.
  visible = true;
  draw('abcd');
  expect(animate).not.toHaveBeenCalled();

  // First reorder inside open drawer glides the promoted row and shifts displaced rows by -56px.
  draw('dabc');
  expect(animate).toHaveBeenCalledTimes(5);
  expect(animate).toHaveBeenNthCalledWith(
    1,
    [{ transform: 'translateY(168px)' }, { transform: 'none' }],
    expect.objectContaining({ duration: 200 }),
  );
  expect(animate).toHaveBeenNthCalledWith(
    2,
    expect.any(Array),
    expect.objectContaining({ duration: 700 }),
  );
  expect(animate).toHaveBeenNthCalledWith(
    3,
    [{ transform: 'translateY(-56px)' }, { transform: 'none' }],
    expect.objectContaining({ duration: 200 }),
  );
});

it('skips unsupported animation and cancels when motion is reduced', () => {
  Reflect.deleteProperty(HTMLElement.prototype, 'animate');
  const render = setup();
  render('ab');
  render('ba');
  Object.defineProperty(HTMLElement.prototype, 'animate', {
    configurable: true,
    value: animate,
  });
  const media = Object.assign(new EventTarget(), { matches: false });
  vi.stubGlobal(
    'matchMedia',
    vi.fn(() => media),
  );
  render('ab', 'updated');
  render('ba', 'updated');
  expect(animate).toHaveBeenCalledTimes(3);
  media.matches = true;
  media.dispatchEvent(new Event('change'));
  render('ab', 'updated');
  render('ba', 'updated');
  expect(animate).toHaveBeenCalledTimes(3);
  for (const result of animate.mock.results)
    expect(result.value.cancel).toHaveBeenCalledOnce();
});

it('disables CSS scroll anchoring and forwards refs across React versions', () => {
  const hostEl = document.createElement('div');
  const root = createRoot(hostEl.attachShadow({ mode: 'open' }));
  unmount = () => act(() => root.unmount());
  const objectRef = { current: null as HTMLDivElement | null };
  let callbackNode: HTMLDivElement | null = null;

  act(() =>
    root.render(
      <StrictMode>
        <SessionList ref={objectRef} style={{ gap: '4px' }}>
          <div className={styles.sessionRow}>a</div>
        </SessionList>
      </StrictMode>,
    ),
  );
  expect(objectRef.current).toBeInstanceOf(HTMLDivElement);
  expect(objectRef.current?.style.overflowAnchor).toBe('none');
  expect(objectRef.current?.style.gap).toBe('4px');

  act(() =>
    root.render(
      <StrictMode>
        <SessionList
          ref={(node) => {
            callbackNode = node;
          }}
        >
          <div className={styles.sessionRow}>a</div>
        </SessionList>
      </StrictMode>,
    ),
  );
  expect(callbackNode).toBeInstanceOf(HTMLDivElement);
  expect((callbackNode as HTMLDivElement | null)?.style.overflowAnchor).toBe(
    'none',
  );
});
