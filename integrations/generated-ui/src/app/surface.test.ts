/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { VIEW_BASE_STYLE, ViewSurface } from './surface.js';

function harness(html: string) {
  const frame = document.createElement('iframe');
  document.body.replaceChildren(frame);
  const content = frame.contentDocument!;
  const onEvent = vi.fn();
  const onError = vi.fn();
  const surface = new ViewSurface(frame, onEvent, onError);
  surface.attach(content, html, 'body { color: black }');
  return { surface, frame, content, onEvent, onError };
}

describe('technical diagrams', () => {
  it('keeps the working tab example within the default tool output limit', () => {
    const skill = readFileSync(
      resolve(import.meta.dirname, '../../skills/generated-ui/SKILL.md'),
      'utf8',
    );
    // Core truncates the middle of large skill results, dropping the example.
    expect(skill.length).toBeLessThan(25_000);
    const example = skill.match(/```html\n([\s\S]*?)\n```/)?.[1];
    const { content } = harness(example ?? '');
    const tabs = content.querySelectorAll<HTMLButtonElement>('[role=tab]');
    expect(tabs).toHaveLength(2);
    expect(content.querySelectorAll('.gu-compare > article')).toHaveLength(2);
    tabs[1].click();
    expect(content.querySelector('[role=tabpanel]:not([hidden])')?.id).toBe(
      tabs[1].getAttribute('aria-controls'),
    );
  });

  const diagram = `
    <div class="gu-tabs">
      <div aria-label="Views">
        <button id="first"><strong>Paths</strong></button><button>Events</button>
      </div>
      <section id="paths"><svg class="gu-terminal"></svg></section>
      <section id="events"><button id="run">Run</button></section>
    </div>`;

  it('switches panels locally, refits and leaves regular buttons alone', () => {
    const h = harness(diagram);
    const { body } = h.content;
    const tabs = body.querySelectorAll<HTMLButtonElement>('button[role=tab]');
    const panels = body.querySelectorAll('section');
    expect(tabs[0].getAttribute('aria-controls')).toBe('paths');
    expect(panels[0].hidden).toBe(false);
    expect(panels[1].hidden).toBe(true);
    const fit = vi.spyOn(h.surface, 'fit');
    tabs[1].click();
    expect(fit).toHaveBeenCalledOnce();
    expect(tabs[1].matches(':focus')).toBe(true);
    expect(panels[0].hidden).toBe(true);
    expect(panels[1].hidden).toBe(false);
    expect(tabs[1].getAttribute('aria-selected')).toBe('true');
    expect(tabs[1].tabIndex).toBe(0);
    expect(tabs[0].tabIndex).toBe(-1);
    h.content.getElementById('run')!.click();
    h.surface.apply([{ kind: 'text', id: 'first', value: 'Architecture' }]);
    expect(panels[0].getAttribute('aria-label')).toBe('Architecture');
    expect(panels[0].hidden).toBe(true);
    tabs[0].click();
    expect(panels[0].hidden).toBe(false);
    expect(h.onEvent).toHaveBeenCalledOnce();
    expect(h.onEvent.mock.calls[0][0].id).toBe('run');
  });

  it.each(['tab', 'input'])(
    'keeps the active panel and %s focus when its tab buttons are replaced',
    (focused) => {
      const { content, surface } = harness(`<div class="gu-tabs">
        <div id="bar"><button>Paths</button><button>Details</button></div>
        <section>Paths</section><section id="details"><input id="query"></section>
      </div>`);
      const oldTab =
        content.querySelectorAll<HTMLButtonElement>('[role=tab]')[1];
      const input = content.querySelector<HTMLInputElement>('input')!;
      oldTab.click();
      (focused === 'tab' ? oldTab : input).focus();
      input.value = 'queue';
      surface.apply([
        {
          kind: 'html',
          id: 'bar',
          value: '<button>Paths</button><button>New details</button>',
        },
      ]);
      const newTab = content.querySelector('[role=tab][aria-selected=true]');
      expect(newTab?.textContent).toBe('New details');
      expect(content.querySelector('section:not([hidden])')?.id).toBe(
        'details',
      );
      expect(content.querySelector('input')).toBe(input);
      expect(input.value).toBe('queue');
      expect(content.activeElement).toBe(focused === 'tab' ? newTab : input);
    },
  );

  it('keeps keyboard focus on the same topic when a group is redrawn', () => {
    const { content, surface } = harness(`<div id="results">${diagram}</div>`);
    content.querySelectorAll<HTMLButtonElement>('[role=tab]')[1].click();
    surface.apply([
      {
        kind: 'html',
        id: 'results',
        value: `<div class="gu-tabs">
          <div><button>Paths</button><button aria-label="Timeline"><svg class="gu-clock"></svg></button></div>
          <section id="paths">Paths</section><section id="events">Updated</section>
        </div>`,
      },
    ]);
    expect(content.activeElement?.getAttribute('aria-controls')).toBe('events');
    const active = content.querySelector('section:not([hidden])');
    expect(active?.getAttribute('aria-label')).toBe('Timeline');
    content.activeElement!.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Home', bubbles: true }),
    );
    expect(content.querySelector('section:not([hidden])')?.id).toBe('paths');
    surface.stop();
    expect(content.querySelector('section[hidden], [role=tab]')).toBeNull();
    expect(content.body.inert).toBe(true);
  });

  it('keeps keyboard selection inside the group after a markup update', () => {
    const h = harness('<div id="host"></div>' + diagram);
    h.surface.apply([
      {
        kind: 'html',
        id: 'host',
        value: diagram.replace(/id="(\w+)"/g, 'id="new-$1"'),
      },
    ]);
    const tabs = h.content.querySelectorAll<HTMLButtonElement>('[role=tab]');
    tabs[0].focus();
    for (const [key, next] of [
      ['ArrowLeft', 1],
      ['ArrowRight', 0],
      ['End', 1],
      ['Home', 0],
    ] as const) {
      h.content.activeElement!.dispatchEvent(
        new KeyboardEvent('keydown', { key, bubbles: true }),
      );
      expect(h.content.activeElement).toBe(tabs[next]);
      expect(tabs[next].getAttribute('aria-selected')).toBe('true');
      expect(tabs[2].getAttribute('aria-selected')).toBe('true');
    }
    expect(h.onEvent).not.toHaveBeenCalled();
  });

  it.each([
    ['surviving wrappers', 'timeouts', 'Timeouts'],
    ['replaced anonymous wrappers', 'timeouts', 'Timeouts'],
    ['removed destination topic', 'details', 'Details'],
    ['exchanged inactive topics', 'timeouts', 'Timeouts'],
  ])(
    'keeps each group selection after moving a topic with %s',
    (mode, id, label) => {
      const paths = ['paths', 'Paths'] as const;
      const events = ['events', 'Events'] as const;
      const details = ['details', 'Details'] as const;
      const timeouts = ['timeouts', 'Timeouts'] as const;
      const topics = (...items: ReadonlyArray<readonly [string, string]>) =>
        '<div>' +
        items.map(([, title]) => `<button>${title}</button>`).join('') +
        '</div>' +
        items
          .map(([id, title]) => `<section id="${id}">${title}</section>`)
          .join('');
      const exchanged = mode === 'exchanged inactive topics';
      const anonymous = mode === 'replaced anonymous wrappers' || exchanged;
      const nextSource = exchanged ? topics(details, events) : topics(paths);
      let nextDestination = topics(events, timeouts);
      if (exchanged) nextDestination = topics(paths, timeouts);
      if (mode === 'removed destination topic')
        nextDestination = topics(details, events);
      const groups = (first: string, second: string) =>
        anonymous
          ? `<div class="gu-tabs">${first}</div><div class="gu-tabs">${second}</div>`
          : `<div class="gu-tabs" id="source">${first}</div><div class="gu-tabs" id="destination">${second}</div>`;
      const { content, surface } = harness(
        `<div id="results">${groups(topics(paths, events), topics(details, timeouts))}</div>`,
      );
      const buttons = content.querySelectorAll<HTMLButtonElement>('[role=tab]');
      buttons[1].click();
      buttons[3].click();
      surface.apply(
        anonymous
          ? [
              {
                kind: 'html',
                id: 'results',
                value: groups(nextSource, nextDestination),
              },
            ]
          : [
              { kind: 'html', id: 'source', value: nextSource },
              { kind: 'html', id: 'destination', value: nextDestination },
            ],
      );
      const visible = Array.from(
        content.querySelectorAll('section:not([hidden])'),
        (panel) => panel.id,
      );
      expect(visible).toEqual([exchanged ? 'events' : 'paths', id]);
      expect(content.activeElement?.textContent).toBe(label);
    },
  );

  it('shows all panels if the enclosing fieldset disables navigation', () => {
    const { content } = harness(
      '<fieldset disabled>' + diagram + '</fieldset>',
    );
    expect(content.querySelector('section[hidden]')).toBeNull();
    expect(content.querySelector('[role=tablist]')).toBeNull();
  });

  it('leaves diagrams readable when the frame blocks tab events', () => {
    const { content, surface } = harness('<div id="host"></div>');
    const dispatch = vi
      .spyOn(content.body, 'dispatchEvent')
      .mockReturnValue(true);
    surface.apply([{ kind: 'html', id: 'host', value: diagram }]);
    expect(content.querySelectorAll('section:not([hidden])')).toHaveLength(2);
    expect(content.querySelector('[role=tablist]')).toBeNull();
    surface.apply([{ kind: 'text', id: 'first', value: 'Updated' }]);
    expect(content.querySelectorAll('section:not([hidden])')).toHaveLength(2);
    expect(dispatch).toHaveBeenCalledOnce();
  });

  it('skips disabled tabs on initial selection and keyboard navigation', () => {
    const { content } = harness(`<div class="gu-tabs">
      <div><button disabled>A</button><button>B</button><button>C</button></div>
      <section>First</section><section>Next</section><section>Last</section>
    </div>`);
    const tabs = content.querySelectorAll<HTMLButtonElement>('[role=tab]');
    expect(tabs[1].getAttribute('aria-selected')).toBe('true');
    tabs[1].dispatchEvent(
      new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true }),
    );
    expect(content.activeElement).toBe(tabs[2]);
  });

  it('restores authored roles, names and focus when the tab list no longer matches', () => {
    const { content, surface } = harness(`<div class="gu-tabs">
      <div id="bar" role="group"><button>Paths</button><button>Events</button></div>
      <section role="region" aria-label="Original" tabindex="-1">Paths</section>
      <section style="display:grid">Events</section>
    </div>`);
    const bar = content.getElementById('bar')!;
    const [paths, events] = content.querySelectorAll('section');
    expect(bar.getAttribute('role')).toBe('tablist');
    surface.apply([{ kind: 'html', id: 'bar', value: '<button>Run</button>' }]);
    expect(
      content.querySelector('section[hidden], [role=tab], [role=tabpanel]'),
    ).toBeNull();
    expect(bar.getAttribute('role')).toBe('group');
    expect(paths.getAttribute('role')).toBe('region');
    expect(paths.getAttribute('aria-label')).toBe('Original');
    expect(paths.getAttribute('tabindex')).toBe('-1');
    expect(events.hasAttribute('aria-label')).toBe(false);
    expect(events.hasAttribute('tabindex')).toBe(false);
    expect(events.style.display).toBe('grid');
    surface.apply([
      {
        kind: 'html',
        id: 'bar',
        value: '<button>One</button><button>Two</button>',
      },
    ]);
    expect(paths.getAttribute('aria-label')).toBe('One');
    expect(events.hidden).toBe(true);
  });

  it.each(['mount', 'update'])(
    'reserves space for all authored steps on %s',
    (phase) => {
      const step =
        '<li><svg class="gu-server"></svg><strong>Send</strong><code>go</code><div>Request</div></li>';
      const lane =
        '<article><h3>Path</h3><ol class="gu-flow">' +
        step.repeat(12) +
        '</ol></article>';
      const panel =
        '<section><div class="gu-compare">' +
        lane.repeat(2) +
        '</div></section>';
      const large =
        '<div class="gu-tabs"><div><button>A</button><button>B</button><button>C</button></div>' +
        panel.repeat(3) +
        '</div>';
      const { content, surface } = harness(
        phase === 'mount' ? large : '<div id="host"></div>',
      );
      if (phase === 'update')
        surface.apply([{ kind: 'html', id: 'host', value: large }]);
      expect(content.querySelectorAll('li')).toHaveLength(72);
      for (const tab of content.querySelectorAll('button')) {
        tab.click();
        const panel = content.querySelector('section:not([hidden])')!;
        expect(panel.getAttribute('aria-label')).toBe(tab.textContent);
        expect(panel.querySelectorAll('svg > path')).toHaveLength(48);
        expect(content.body.querySelectorAll('*').length).toBeLessThanOrEqual(
          512,
        );
      }
    },
  );

  it('uses only spare elements for icons, even when a later update needs the space', () => {
    const { content, surface } = harness(
      '<div id="host"></div><svg class="gu-stack"></svg>',
    );
    expect(content.querySelectorAll('svg > path')).toHaveLength(2);
    surface.apply([{ kind: 'html', id: 'host', value: '<i></i>'.repeat(510) }]);
    expect(content.body.querySelectorAll('*')).toHaveLength(512);
    expect(content.querySelector('svg > path')).toBeNull();
    surface.apply([{ kind: 'text', id: 'host', value: 'Done' }]);
    expect(content.querySelectorAll('svg > path')).toHaveLength(2);
  });

  it('keeps unmatched content readable and preserves supplied SVGs on invalid updates', () => {
    const h = harness(diagram.replace('<button>Events</button>', ''));
    expect(h.content.querySelector('section[hidden]')).toBeNull();
    expect(h.content.querySelectorAll('svg > path')).toHaveLength(2);
    h.surface.apply([
      {
        kind: 'html',
        id: 'paths',
        value: '<svg class="gu-clock"><circle r="2"/></svg>',
      },
    ]);
    expect(h.content.querySelector('svg > circle')).not.toBeNull();
    expect(h.content.querySelector('svg > path')).toBeNull();
    expect(() =>
      h.surface.apply([
        {
          kind: 'html',
          id: 'paths',
          value: '<i></i>'.repeat(513),
        },
      ]),
    ).toThrow(/too many elements/);
    expect(h.content.querySelector('svg > circle')).not.toBeNull();
  });
});

describe('view height', () => {
  it('grows and shrinks with its content within the bounds', () => {
    const h = harness('<p id="out">Ready</p>');
    // jsdom lays out nothing; give the frame the width a browser would.
    Object.defineProperty(h.frame, 'clientWidth', { value: 600 });
    const body = h.content.body;
    body.style.margin = '12px';
    const sized = (height: number) => {
      body.getBoundingClientRect = () => ({ height }) as DOMRect;
      h.surface.fit();
      return h.frame.style.height;
    };
    expect(sized(300)).toBe('326px');
    expect(sized(40)).toBe('80px');
    expect(sized(5000)).toBe('3600px');
    body.getBoundingClientRect = () => ({ height: 200 }) as DOMRect;
    h.surface.apply([{ kind: 'text', id: 'out', value: 'Updated' }]);
    expect(h.frame.style.height).toBe('226px');
  });
});

describe('view height with viewport-sized content', () => {
  it('does not grow the frame on its own resize', () => {
    const h = harness('<p id="out">Ready</p>');
    let width = 600;
    Object.defineProperty(h.frame, 'clientWidth', { get: () => width });
    const body = h.content.body;
    body.style.margin = '12px';
    // Like body{min-height:100vh}: the body is as tall as the frame.
    let measured = 0;
    body.getBoundingClientRect = () => {
      measured++;
      return { height: parseFloat(h.frame.style.height) || 0 } as DOMRect;
    };
    h.surface.fit();
    expect(h.frame.style.height).toBe('106px');
    // Writing the height resizes the frame; that resize is not measured.
    h.content.defaultView!.dispatchEvent(new Event('resize'));
    h.content.defaultView!.dispatchEvent(new Event('resize'));
    expect(h.frame.style.height).toBe('106px');
    expect(measured).toBe(1);
    // A width change reflows the content, so it is measured again.
    body.getBoundingClientRect = () => ({ height: 300 }) as DOMRect;
    width = 400;
    h.content.defaultView!.dispatchEvent(new Event('resize'));
    expect(h.frame.style.height).toBe('326px');
  });

  it('contains child margins in the measured body', () => {
    // A first child's margin would otherwise collapse through the body and
    // escape its measured height.
    expect(VIEW_BASE_STYLE).toContain('body{margin:12px;display:flow-root;');
  });
});

describe('view height before layout', () => {
  it('does not measure a hidden or zero-width frame', () => {
    const h = harness('<p id="out">Ready</p>');
    h.content.body.getBoundingClientRect = () => ({ height: 5000 }) as DOMRect;
    h.frame.style.height = '';
    h.surface.fit();
    expect(h.frame.style.height).toBe('');
    Object.defineProperty(h.frame, 'clientWidth', { value: 600 });
    h.frame.hidden = true;
    h.surface.fit();
    expect(h.frame.style.height).toBe('');
    h.frame.hidden = false;
    h.surface.fit();
    expect(h.frame.style.height).toBe('3600px');
  });
});

describe('host theme in the view document', () => {
  it('pins the color scheme and copies standard style variables', () => {
    const h = harness('<p id="out">Ready</p>');
    const root = h.content.documentElement;
    expect(root.style.colorScheme).toBe('light dark');
    h.surface.setHostStyle({
      theme: 'dark',
      variables: {
        '--color-text-primary': 'oklch(98.5% 0 0)',
        '--color-border-primary': 'oklch(100% 0 0/.1)',
        '--font-sans': '-apple-system, "Segoe UI", system-ui',
        '--border-radius-md': '6px',
      },
    });
    expect(root.style.colorScheme).toBe('dark');
    expect(root.style.getPropertyValue('--color-text-primary')).toBe(
      'oklch(98.5% 0 0)',
    );
    expect(root.style.getPropertyValue('--font-sans')).toBe(
      '-apple-system, "Segoe UI", system-ui',
    );
    h.surface.setHostStyle({
      theme: 'light',
      variables: { '--color-text-primary': 'rgb(10, 10, 10)' },
    });
    expect(root.style.colorScheme).toBe('light');
    expect(root.style.getPropertyValue('--color-text-primary')).toBe(
      'rgb(10, 10, 10)',
    );
    expect(root.style.getPropertyValue('--color-border-primary')).toBe('');
  });

  it('ignores non-standard names and values that could escape a declaration', () => {
    const h = harness('<p id="out">Ready</p>');
    h.surface.setHostStyle({
      variables: {
        '--color-text-primary': 'red; background: url(/secret)',
        '--color-text-secondary': '}body{display:none',
        '--gu-text': 'red',
        color: 'red',
        '--color-text-danger': 'rgb(231, 0, 11)',
      },
    });
    const style = h.content.documentElement.style;
    expect(style.getPropertyValue('--color-text-primary')).toBe('');
    expect(style.getPropertyValue('--color-text-secondary')).toBe('');
    expect(style.getPropertyValue('--gu-text')).toBe('');
    expect(style.color).toBe('');
    expect(style.getPropertyValue('--color-text-danger')).toBe(
      'rgb(231, 0, 11)',
    );
  });

  it('applies a theme received before the view mounts', () => {
    const frame = document.createElement('iframe');
    document.body.replaceChildren(frame);
    const surface = new ViewSurface(frame, vi.fn(), vi.fn());
    surface.setHostStyle({
      theme: 'dark',
      variables: { '--color-text-primary': 'rgb(250, 250, 250)' },
    });
    surface.attach(frame.contentDocument!, '<p id="out">Ready</p>', '');
    const root = frame.contentDocument!.documentElement;
    expect(root.style.colorScheme).toBe('dark');
    expect(root.style.getPropertyValue('--color-text-primary')).toBe(
      'rgb(250, 250, 250)',
    );
  });
});

describe('generated markup display', () => {
  it('preserves valid common IDs without exposing named DOM properties to the renderer', () => {
    const ids = [
      'reset',
      'submit',
      'action',
      'title',
      'name',
      'style',
      'length',
      'constructor',
      'body',
      'head',
      'getElementById',
    ];
    const h = harness(
      ids.map((id) => `<button id="${id}">${id}</button>`).join('') +
        '<form id="createElement"><input name="querySelectorAll" id="value"></form>',
    );
    for (const id of ids) {
      const button = h.content.getElementById(id)!;
      expect(button?.id).toBe(id);
      button.dispatchEvent(new Event('click', { bubbles: true }));
      expect(h.onEvent.mock.lastCall?.[0].id).toBe(id);
      h.surface.apply([{ kind: 'text', id, value: 'Updated' }]);
      expect(button.textContent).toBe('Updated');
    }
    expect(h.content.querySelector('form')).toBeNull();
    expect(h.content.body.tagName).toBe('BODY');
    expect(h.content.head.tagName).toBe('HEAD');
    expect(typeof h.content.createElement).toBe('function');
    expect(typeof h.content.querySelectorAll).toBe('function');
  });

  it('removes active content, external sources and handler attributes in initial and updated markup', () => {
    const h = harness(
      '<div id="view"><script>parent.pwned=1</script><input id="rate" value="3" oninput="parent.pwned=1">' +
        '<iframe src="https://example.invalid"></iframe><a href="javascript:alert(1)">link</a>' +
        '<svg><foreignObject><iframe src="/session"></iframe></foreignObject><use href="/secret"/></svg>' +
        '<img src="/secret"><form action="/session"><button id="go" formaction="/session">Go</button></form></div>',
    );
    expect(
      h.content.querySelector('script,iframe,a,img,form,foreignObject,use'),
    ).toBeNull();
    expect(
      h.content.querySelector('[oninput],[formaction],[href],[src]'),
    ).toBeNull();
    h.surface.apply([
      {
        kind: 'html',
        id: 'view',
        value:
          '<p id="out" onclick="alert(1)">Safe</p><script>alert(1)</script>',
      },
    ]);
    expect(h.content.getElementById('out')?.textContent).toBe('Safe');
    expect(h.content.querySelector('script,[onclick]')).toBeNull();
  });

  it('delegates current input state and nested button clicks without invoking host actions', () => {
    const h = harness(
      '<input id="rate" value="3"><input id="enabled" type="checkbox" checked><button id="go"><span>Calculate</span></button><output id="out"></output>',
    );
    const input = h.content.getElementById('rate') as HTMLInputElement;
    input.value = '7';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    expect(h.onEvent).toHaveBeenLastCalledWith({
      id: 'rate',
      type: 'input',
      value: '7',
      checked: false,
    });
    expect(h.surface.inputs()).toEqual({
      rate: { value: '7', checked: false },
      enabled: { value: 'on', checked: true },
    });
    h.content
      .querySelector('span')!
      .dispatchEvent(new Event('click', { bubbles: true }));
    expect(h.onEvent.mock.lastCall?.[0].id).toBe('go');
    h.surface.apply([
      { kind: 'text', id: 'out', value: '<script>text only</script>' },
      { kind: 'value', id: 'rate', value: '9' },
    ]);
    expect(h.content.getElementById('out')?.textContent).toBe(
      '<script>text only</script>',
    );
    expect(h.surface.inputs()['rate'].value).toBe('9');
    expect(h.content.querySelector('script')).toBeNull();
  });

  it('keeps a declared maxlength and bounds undeclared controls at 2048', () => {
    const h = harness(
      '<input id="tight" maxlength="5"><input id="loose"><input id="wide" maxlength="5000"><textarea id="notes" maxlength="200"></textarea><input id="zero" maxlength="0"><textarea id="invalid" maxlength="-1"></textarea><output id="out"></output>',
    );
    const lengths = () =>
      Object.fromEntries(
        Array.from(
          h.content.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>(
            'input,textarea',
          ),
          (control) => [control.id, control.maxLength],
        ),
      );
    const expected = {
      tight: 5,
      loose: 2048,
      wide: 2048,
      notes: 200,
      zero: 0,
      invalid: 2048,
    };
    expect(lengths()).toEqual(expected);
    h.surface.apply([{ kind: 'text', id: 'out', value: 'Updated' }]);
    expect(lengths()).toEqual(expected);
  });

  it('renders the checked radio the markup declares', () => {
    const h = harness(
      '<input type="radio" name="plan" id="plan-a" value="a"><input type="radio" name="plan" id="plan-b" value="b" checked><input id="alone" type="radio" name="solo" checked><div id="dynamic"></div><output id="out"></output>',
    );
    expect(h.surface.inputs()['plan-b'].checked).toBe(true);
    expect(h.surface.inputs()['plan-a'].checked).toBe(false);
    expect(h.surface.inputs()['alone'].checked).toBe(true);
    (h.content.getElementById('plan-a') as HTMLInputElement).click();
    h.surface.apply([{ kind: 'text', id: 'out', value: 'Updated' }]);
    expect(h.surface.inputs()['plan-a'].checked).toBe(true);
    expect(h.surface.inputs()['plan-b'].checked).toBe(false);
    h.surface.apply([
      {
        kind: 'html',
        id: 'dynamic',
        value:
          '<input id="newA" type="radio" name="new"><input id="newB" type="radio" name="new" checked>',
      },
    ]);
    expect(h.surface.inputs()['newA'].checked).toBe(false);
    expect(h.surface.inputs()['newB'].checked).toBe(true);
    (h.content.getElementById('newA') as HTMLInputElement).click();
    expect(h.surface.inputs()['newA'].checked).toBe(true);
    expect(h.surface.inputs()['newB'].checked).toBe(false);
    expect(h.surface.inputs()['plan-a'].checked).toBe(true);
  });

  it('returns live normalized values, including controls created by the batch', () => {
    const h = harness(
      '<input id="number" type="number" value="3"><input id="range" type="range" min="0" max="100" value="20"><select id="choice"><option value="a">A</option></select><input id="plan-a" type="radio" name="plan" checked><input id="plan-b" type="radio" name="plan"><div id="dynamic"></div>',
    );
    (h.content.getElementById('plan-b') as HTMLInputElement).click();
    const outcome = h.surface.apply([
      { kind: 'value', id: 'number', value: 'invalid' },
      { kind: 'value', id: 'range', value: '500' },
      { kind: 'value', id: 'choice', value: 'missing' },
      {
        kind: 'html',
        id: 'dynamic',
        value: '<input id="added" value="Initial">',
      },
      { kind: 'value', id: 'added', value: 'Updated' },
    ]);
    expect(outcome).toEqual({
      kind: 'applied',
      inputs: {
        number: { value: '', checked: false },
        range: { value: '100', checked: false },
        choice: { value: '', checked: false },
        'plan-a': { value: 'on', checked: false },
        'plan-b': { value: 'on', checked: true },
        added: { value: 'Updated', checked: false },
      },
    });
    expect(outcome).toEqual({ kind: 'applied', inputs: h.surface.inputs() });
    (h.content.getElementById('range') as HTMLInputElement).value = '7';
    expect(outcome.kind === 'applied' && outcome.inputs['range'].value).toBe(
      '100',
    );
    expect(
      h.surface.apply([{ kind: 'html', id: 'dynamic', value: '' }]),
    ).toEqual({
      kind: 'applied',
      inputs: {
        number: { value: '', checked: false },
        range: { value: '7', checked: false },
        choice: { value: '', checked: false },
        'plan-a': { value: 'on', checked: false },
        'plan-b': { value: 'on', checked: true },
      },
    });
  });

  it('keeps a newer checkbox edit and all outputs when old markup would replace it', () => {
    const h = harness(
      '<div id="controls"><input id="enabled" type="checkbox"></div><output id="out">Original</output>',
    );
    const before = h.surface.inputs();
    const checkbox = h.content.getElementById('enabled') as HTMLInputElement;
    checkbox.checked = true;
    const outcome = h.surface.apply(
      [
        { kind: 'text', id: 'out', value: 'Stale' },
        {
          kind: 'html',
          id: 'controls',
          value: '<input id="enabled" type="checkbox">',
        },
      ],
      before,
    );
    expect(outcome).toEqual({
      kind: 'superseded',
      inputs: { enabled: { value: 'on', checked: true } },
    });
    expect(h.content.getElementById('enabled')).toBe(checkbox);
    expect(h.surface.inputs()['enabled'].checked).toBe(true);
    expect(h.content.getElementById('out')?.textContent).toBe('Original');
  });

  it('applies an old batch when it preserves newer control values', () => {
    const h = harness(
      '<input id="rate" value="3"><div id="out">Original</div>',
    );
    const before = h.surface.inputs();
    (h.content.getElementById('rate') as HTMLInputElement).value = '7';
    expect(
      h.surface.apply(
        [{ kind: 'html', id: 'out', value: '<span>Updated</span>' }],
        before,
      ),
    ).toEqual({
      kind: 'applied',
      inputs: { rate: { value: '7', checked: false } },
    });
    expect(h.content.getElementById('out')?.textContent).toBe('Updated');
  });

  it('rejects an invalid batch before treating its value update as superseded', () => {
    const h = harness(
      '<input id="rate" value="3"><output id="out">Original</output>',
    );
    const before = h.surface.inputs();
    (h.content.getElementById('rate') as HTMLInputElement).value = '7';
    expect(() =>
      h.surface.apply(
        [
          { kind: 'text', id: 'out', value: 'Changed' },
          { kind: 'value', id: 'rate', value: '9' },
          { kind: 'text', id: 'missing', value: 'Invalid' },
        ],
        before,
      ),
    ).toThrow(/missing/);
    expect(h.content.getElementById('out')?.textContent).toBe('Original');
    expect(h.surface.inputs()['rate'].value).toBe('7');
  });

  it('rejects duplicate IDs, unsupported controls and excessive markup or input data', () => {
    expect(() => harness('<div id="same"></div><input id="same">')).toThrow(
      /unique/,
    );
    expect(() => harness('<input id="upload" type="file">')).toThrow(
      /input type/,
    );
    expect(() =>
      harness(
        '<select id="multi" multiple><option value="a">A</option></select>',
      ),
    ).toThrow(/input type/);
    expect(() => harness('<input>')).toThrow(/unique ID/);
    expect(() => harness('<span></span>'.repeat(513))).toThrow(/elements/);
    const h = harness('<input id="value">');
    (h.content.getElementById('value') as HTMLInputElement).value = 'x'.repeat(
      2049,
    );
    expect(() => h.surface.inputs()).toThrow(/too long/);
  });

  it('delegates an ID-less button click to its identified container', () => {
    const h = harness(
      '<div id="actions"><button><span>Go</span></button></div>',
    );
    h.content
      .querySelector('span')!
      .dispatchEvent(new Event('click', { bubbles: true }));
    expect(h.onEvent).toHaveBeenCalledWith({
      id: 'actions',
      type: 'click',
      value: '',
      checked: false,
    });
  });

  it.each([
    ['text', (value: string) => `<input id="field" value="${value}">`, 'x'],
    [
      'textarea',
      (value: string) => `<textarea id="field">${value}</textarea>`,
      'x',
    ],
    [
      'number',
      (value: string) => `<input id="field" type="number" value="${value}">`,
      'number',
    ],
    [
      'select',
      (value: string) =>
        `<select id="field"><option value="${value}">Choice</option></select>`,
      'x',
    ],
  ])('validates %s values when accepting markup', (_kind, markup, format) => {
    const value = (length: number) =>
      format === 'number' ? `0.${'0'.repeat(length - 3)}1` : 'x'.repeat(length);
    const h = harness(markup(value(2048)));
    expect(h.surface.inputs()['field'].value).toHaveLength(2048);
    expect(() => harness(markup(value(2049)))).toThrow(/too long/);
  });

  it('rejects oversized values in unselected options', () => {
    expect(() =>
      harness(
        `<select id="field"><option value="ok">Initial</option><option value="${'x'.repeat(2049)}">Later</option></select>`,
      ),
    ).toThrow(/too long/);
  });

  it('rejects combined input snapshots over the byte budget', () => {
    expect(() =>
      harness(
        `<div>${Array.from({ length: 9 }, (_, i) => `<input id="field${i}" value="${'界'.repeat(650)}">`).join('')}</div>`,
      ),
    ).toThrow(/input limit/);
  });

  it.each([
    ['duplicate ID', '<div id="view">Duplicate</div>', /unique/],
    ['invalid ID', '<div id="1bad"></div>', /unique/],
    ['unsupported input', '<input id="upload" type="file">', /input type/],
    ['multiple select', '<select id="multi" multiple></select>', /input type/],
    [
      'input count',
      Array.from({ length: 65 }, (_, i) => `<input id="field${i}">`).join(''),
      /too many inputs/,
    ],
    [
      'long number',
      `<input id="number" type="number" value="0.${'0'.repeat(2046)}1">`,
      /too long/,
    ],
  ])(
    'keeps the whole batch unchanged when rejecting %s',
    (_name, html, error) => {
      const h = harness(
        '<div id="view">Original</div><div id="other"></div><input id="rate" value="3"><button id="go">Go</button>',
      );
      const input = h.content.getElementById('rate') as HTMLInputElement;
      input.value = '7';
      expect(() =>
        h.surface.apply([
          { kind: 'value', id: 'rate', value: '10' },
          { kind: 'text', id: 'view', value: 'Changed' },
          { kind: 'html', id: 'other', value: html },
        ]),
      ).toThrow(error);
      expect(h.content.getElementById('view')?.textContent).toBe('Original');
      expect(h.content.getElementById('other')?.childElementCount).toBe(0);
      expect(h.content.getElementById('rate')).toBe(input);
      expect(h.surface.inputs()['rate'].value).toBe('7');
      h.content
        .getElementById('go')!
        .dispatchEvent(new Event('click', { bubbles: true }));
      expect(h.onEvent.mock.lastCall?.[0].id).toBe('go');
      expect(h.onError).not.toHaveBeenCalled();
    },
  );

  it('rejects oversized text on a textarea without corrupting live input state', () => {
    const h = harness(
      '<textarea id="notes">Original</textarea><output id="out">Original</output>',
    );
    expect(() =>
      h.surface.apply([
        { kind: 'text', id: 'out', value: 'Changed' },
        { kind: 'text', id: 'notes', value: 'x'.repeat(3000) },
      ]),
    ).toThrow(/too long/);
    expect(h.surface.inputs()['notes'].value).toBe('Original');
    expect(h.content.getElementById('out')?.textContent).toBe('Original');
  });

  it('uses native text content without replacing a control value', () => {
    const h = harness(
      '<select id="opts"><option value="a">A</option></select><input id="num" type="number" value="3"><output id="out"></output>',
    );
    h.surface.apply([{ kind: 'text', id: 'opts', value: 'None' }]);
    expect(h.content.querySelectorAll('#opts option')).toHaveLength(0);
    expect(h.surface.inputs()['opts'].value).toBe('');
    h.surface.apply([
      { kind: 'html', id: 'opts', value: '<option value="b">B</option>' },
      { kind: 'text', id: 'num', value: 'X' },
    ]);
    expect(h.surface.inputs()['opts'].value).toBe('b');
    expect(h.surface.inputs()['num'].value).toBe('3');
    h.content
      .getElementById('out')!
      .dispatchEvent(new Event('click', { bubbles: true }));
    expect(h.onEvent.mock.lastCall?.[0].id).toBe('out');
    expect(h.onError).not.toHaveBeenCalled();
  });

  it('preserves edited textarea values when replacing their default text', () => {
    const h = harness('<textarea id="notes">Initial</textarea>');
    const notes = h.content.getElementById('notes') as HTMLTextAreaElement;
    notes.value = 'User typed';
    h.surface.apply([{ kind: 'text', id: 'notes', value: 'Reset' }]);
    expect(notes.value).toBe('User typed');
    expect(notes.textContent).toBe('Reset');
    h.surface.apply([{ kind: 'text', id: 'notes', value: 'x'.repeat(3000) }]);
    expect(notes.textContent).toHaveLength(3000);
    expect(h.surface.inputs()['notes'].value).toBe('User typed');
  });

  it('validates the live option selection projected into a batch', () => {
    const h = harness(
      `<select id="s"><option value="${'y'.repeat(2000)}">Long</option><option value="b">B</option></select>` +
        Array.from(
          { length: 7 },
          (_, i) => `<textarea id="t${i}"></textarea>`,
        ).join('') +
        '<output id="out"></output>',
    );
    (h.content.getElementById('s') as HTMLSelectElement).selectedIndex = 1;
    for (let i = 0; i < 7; i++) {
      (h.content.getElementById(`t${i}`) as HTMLTextAreaElement).value =
        'x'.repeat(2000);
    }
    h.surface.apply([{ kind: 'text', id: 'out', value: 'ok' }]);
    expect(h.content.getElementById('out')?.textContent).toBe('ok');
  });

  it('rejects a whole batch when its live selection exceeds the input budget', () => {
    const h = harness(
      `<select id="s"><option value="a">A</option><option value="${'y'.repeat(2000)}">Long</option></select>` +
        Array.from(
          { length: 7 },
          (_, i) => `<textarea id="t${i}"></textarea>`,
        ).join('') +
        '<output id="out">Original</output><output id="other">Original</output>',
    );
    (h.content.getElementById('s') as HTMLSelectElement).selectedIndex = 1;
    for (let i = 0; i < 7; i++) {
      (h.content.getElementById(`t${i}`) as HTMLTextAreaElement).value =
        'x'.repeat(2000);
    }
    expect(() =>
      h.surface.apply([
        { kind: 'text', id: 'out', value: 'Changed' },
        { kind: 'text', id: 'other', value: 'Changed' },
      ]),
    ).toThrow(/input limit/);
    expect(h.content.getElementById('out')?.textContent).toBe('Original');
    expect(h.content.getElementById('other')?.textContent).toBe('Original');
  });

  it('projects an unselected dropdown without charging its first option', () => {
    const h = harness(
      `<select id="s"><option value="${'y'.repeat(2048)}">Long</option></select>` +
        Array.from(
          { length: 7 },
          (_, i) => `<textarea id="t${i}"></textarea>`,
        ).join('') +
        '<output id="out"></output>',
    );
    h.surface.apply([{ kind: 'value', id: 's', value: 'missing' }]);
    const select = h.content.getElementById('s') as HTMLSelectElement;
    expect(select.selectedIndex).toBe(-1);
    for (let i = 0; i < 7; i++) {
      (h.content.getElementById(`t${i}`) as HTMLTextAreaElement).value =
        'x'.repeat(2000);
    }
    expect(h.surface.inputs()['s'].value).toBe('');
    h.surface.apply([{ kind: 'text', id: 'out', value: 'ok' }]);
    expect(h.content.getElementById('out')?.textContent).toBe('ok');
    expect(select.selectedIndex).toBe(-1);
    expect(h.onError).not.toHaveBeenCalled();
  });

  it('reports an over-limit live snapshot through the error channel', () => {
    const h = harness(
      Array.from(
        { length: 9 },
        (_, i) => `<textarea id="t${i}"></textarea>`,
      ).join(''),
    );
    for (let i = 0; i < 9; i++) {
      (h.content.getElementById(`t${i}`) as HTMLTextAreaElement).value =
        '界'.repeat(650);
    }
    h.content
      .getElementById('t0')!
      .dispatchEvent(new Event('input', { bubbles: true }));
    expect(h.onError).toHaveBeenCalledWith(
      'The view exceeded its input limit.',
    );
    expect(h.onEvent).not.toHaveBeenCalled();
  });

  it('validates implicit option values while allowing ordinary label and dropdown updates', () => {
    const h = harness(
      '<select id="choices"><option id="first">First</option></select><p id="out"></p>',
    );
    expect(() =>
      h.surface.apply([{ kind: 'text', id: 'first', value: 'x'.repeat(2049) }]),
    ).toThrow(/too long/);
    expect(h.surface.inputs()['choices'].value).toBe('First');
    h.surface.apply([
      { kind: 'text', id: 'first', value: 'Renamed' },
      { kind: 'text', id: 'out', value: 'x'.repeat(5000) },
    ]);
    expect(h.surface.inputs()['choices'].value).toBe('Renamed');
    expect(h.content.getElementById('out')?.textContent).toHaveLength(5000);
    h.surface.apply([
      {
        kind: 'html',
        id: 'choices',
        value: '<option value="next">Next</option>',
      },
    ]);
    expect(h.surface.inputs()['choices'].value).toBe('next');
    h.surface.apply([{ kind: 'html', id: 'choices', value: '' }]);
    expect(h.content.querySelectorAll('option')).toHaveLength(0);
    expect(h.surface.inputs()['choices'].value).toBe('');
  });

  it('retains live control values, selected options and focus after a valid batch', () => {
    const h = harness(
      '<input id="rate" value="3"><input id="check" type="checkbox"><textarea id="notes">Initial</textarea><select id="choice"><option value="a">A</option><option value="b">B</option></select><output id="out"></output>',
    );
    const input = h.content.getElementById('rate') as HTMLInputElement;
    const check = h.content.getElementById('check') as HTMLInputElement;
    const notes = h.content.getElementById('notes') as HTMLTextAreaElement;
    const choice = h.content.getElementById('choice') as HTMLSelectElement;
    input.value = '7';
    input.focus();
    check.checked = true;
    notes.value = 'Edited';
    choice.selectedIndex = 1;
    h.surface.apply([{ kind: 'text', id: 'out', value: 'Updated' }]);
    expect(h.content.getElementById('rate')).toBe(input);
    expect(h.content.activeElement).toBe(input);
    expect(h.surface.inputs()).toEqual({
      rate: { value: '7', checked: false },
      check: { value: 'on', checked: true },
      notes: { value: 'Edited', checked: false },
      choice: { value: 'b', checked: false },
    });
    expect(choice.selectedIndex).toBe(1);
    expect(h.content.getElementById('out')?.textContent).toBe('Updated');
  });

  it('updates elements created earlier in a valid batch and preserves table wrappers', () => {
    const h = harness('<div id="view"></div>');
    const outcome = h.surface.apply([
      {
        kind: 'html',
        id: 'view',
        value:
          '<input id="rate" value="3"><table><tbody><tr><td id="score">Initial</td></tr></tbody></table>',
      },
      { kind: 'value', id: 'rate', value: '7' },
      { kind: 'text', id: 'score', value: '14' },
    ]);
    expect(outcome).toEqual({
      kind: 'applied',
      inputs: { rate: { value: '7', checked: false } },
    });
    expect(h.surface.inputs()['rate'].value).toBe('7');
    expect(
      h.content.querySelector('table > tbody > tr > td')?.textContent,
    ).toBe('14');
  });

  it('rejects updates outside the generated body, oversized batches and accumulated node growth', () => {
    const h = harness('<div id="view"></div><div id="other"></div>');
    h.content.head.id = 'outside';
    expect(() =>
      h.surface.apply([{ kind: 'text', id: 'outside', value: 'no' }]),
    ).toThrow(/missing/);
    expect(() =>
      h.surface.apply(
        Array.from({ length: 65 }, () => ({
          kind: 'text' as const,
          id: 'view',
          value: '',
        })),
      ),
    ).toThrow(/output limit/);
    h.surface.apply([
      { kind: 'html', id: 'view', value: '<span></span>'.repeat(500) },
    ]);
    expect(() =>
      h.surface.apply([
        { kind: 'html', id: 'other', value: '<span></span>'.repeat(11) },
      ]),
    ).toThrow(/elements/);
    expect(h.content.getElementById('other')?.childElementCount).toBe(0);
  });

  it('stops interaction and ignores updates after cancellation', () => {
    const h = harness(
      '<button id="go">Go</button><output id="out">Initial</output>',
    );
    h.surface.stop();
    h.content
      .getElementById('go')!
      .dispatchEvent(new Event('click', { bubbles: true }));
    expect(
      h.surface.apply([{ kind: 'text', id: 'out', value: 'Late' }]),
    ).toEqual({ kind: 'stopped' });
    expect(h.onEvent).not.toHaveBeenCalled();
    expect(h.content.getElementById('out')?.textContent).toBe('Initial');
    expect(h.content.body.inert).toBe(true);
  });

  it('returns stopped without accessing content before a frame is attached', () => {
    const frame = document.createElement('iframe');
    const surface = new ViewSurface(frame, vi.fn(), vi.fn());
    surface.stop();
    expect(
      surface.apply([{ kind: 'text', id: 'missing', value: 'Late' }]),
    ).toEqual({ kind: 'stopped' });
  });

  it('mounts a script-disabled frame with an independent restrictive CSP', async () => {
    const frame = document.createElement('iframe');
    document.body.replaceChildren(frame);
    const surface = new ViewSurface(frame, vi.fn(), vi.fn());
    const pending = surface.mount('<p>View</p>', '');
    expect(frame.getAttribute('sandbox')).toBe('allow-same-origin');
    expect(frame.srcdoc).toContain('default-src &#39;none&#39;');
    expect(frame.srcdoc).toContain('script-src &#39;none&#39;');
    expect(frame.referrerPolicy).toBe('no-referrer');
    surface.stop();
    await expect(pending).rejects.toThrow('View stopped.');
  });
});
