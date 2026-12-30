/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Deterministic replay of the #14019 acceptance cases through the real daemon,
 * Web Shell, bundled Generated UI provider and Chromium. The model is replaced
 * by reference documents, so this measures what the runtime and host support.
 *
 * Opt-in: set QWEN_GENERATED_UI_ACCEPTANCE=1 (needs a bundled `dist/cli.js`
 * via TEST_CLI_PATH and Playwright Chromium). The expected status table is
 * pinned: a later stage that adds a capability flips its entries here.
 */

import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { ToolNames } from '@qwen-code/qwen-code-core/tools/tool-names.js';
import { build } from 'esbuild';
import { chromium, errors } from 'playwright';
import { afterEach, describe, expect, it, onTestFinished } from 'vitest';
import {
  runActivityForm,
  runBillSplitter,
  runChecklist,
  runComparator,
} from './cases.js';
import {
  SHOW_TOOL,
  setValue,
  startAcceptanceEnv,
  text,
  waitForStill,
  type AcceptanceEnv,
  type ReplayScript,
} from './harness.js';
import {
  ACTIVITY_FORM_PROMPT,
  BILL_SPLITTER_PROMPT,
  CHECKLIST_PROMPT,
  COMPARATOR_PROMPT,
  COMPARATOR_RESET_PROMPT,
  COMPARATOR_SUPPORT_PROMPT,
} from './prompts.js';
import {
  activityFormReplay,
  billSplitterReplay,
  checklistReplay,
  comparatorReplay,
  singleCard,
} from './replay.js';
import {
  renderMarkdown,
  statusMap,
  type CaseResult,
  type CheckResult,
} from './report.js';
import { toolUse } from './tool-use.js';

const enabled = process.env['QWEN_GENERATED_UI_ACCEPTANCE'] === '1';

let env: AcceptanceEnv | undefined;
afterEach(async () => {
  await env?.close();
  env = undefined;
});

async function run(
  name: string,
  script: ReplayScript,
  drive: (env: AcceptanceEnv) => Promise<CheckResult[]>,
  workspaces = 1,
): Promise<CaseResult> {
  env = await startAcceptanceEnv({
    mode: { kind: 'replay', script },
    workspaces,
  });
  const checks = await drive(env);
  const requests = env.mainRequests();
  const otherTools = new Set(
    requests
      .flatMap((request) => request.tools)
      .filter((name) => name !== SHOW_TOOL && name !== ToolNames.SKILL),
  );
  expect([...otherTools]).toEqual([]);
  const result: CaseResult = {
    case: name,
    model: 'replay',
    trial: 1,
    ...toolUse(requests),
    secondsToFirstCard:
      env.firstCardMs === undefined
        ? undefined
        : Math.round(env.firstCardMs / 1000),
    checks,
  };
  const out = process.env['QWEN_GENERATED_UI_ACCEPTANCE_OUT'];
  if (out) {
    await fs.mkdir(out, { recursive: true });
    await fs.writeFile(
      path.join(out, `replay-${name}.json`),
      JSON.stringify(result, null, 2),
    );
  }
  console.log(renderMarkdown([result]));
  return result;
}

describe.runIf(enabled)('Generated UI acceptance replay (#14019)', () => {
  it('keeps diagram panels exclusive and steps aligned under wrapped headings', async () => {
    const steps = '<ol class="gu-flow">' + '<li>Step</li>'.repeat(5) + '</ol>';
    const script = singleCard({
      title: 'Request paths',
      summary: 'Compare two paths and check the timeout.',
      html: `<div class="gu-tabs">
        <div><button>Paths</button><button>Timeout</button></div>
        <section id="paths"><div class="gu-compare">
          <article><h3>Client<small>CLI</small></h3>${steps}</article>
          <article><h3>Server<small style="flex-basis:100%">Local implementation</small></h3>${steps}</article>
        </div></section>
        <section id="timeout" style="display:flex!important"><div class="gu-compare">
          <article><h3>Client</h3>${steps}</article>
          <article><h3>Server</h3>${steps}<small>Timeout varies.</small></article>
        </div></section>
      </div>`,
      css: '#paths {display:grid!important} .gu-compare {width:640px}',
      javascript: '',
    });
    env = await startAcceptanceEnv({ mode: { kind: 'replay', script } });
    await env.startSession('Compare request paths and timeouts.');
    const { view } = await env.waitForCard(0);
    await env.waitForIdle();
    const visible = () =>
      view
        .locator('section:visible')
        .evaluateAll((panels) => panels.map((p) => p.id));
    expect.soft(await visible()).toEqual(['paths']);
    const rows = () =>
      view
        .locator('section:visible article')
        .evaluateAll((articles) =>
          articles.map((article) =>
            Array.from(
              article.querySelectorAll('li'),
              (li) => li.getBoundingClientRect().top,
            ),
          ),
        );
    const [left, right] = await rows();
    expect(left).toHaveLength(5);
    expect.soft(left).toEqual(right);
    await view.getByRole('tab', { name: 'Timeout' }).click();
    expect.soft(await visible()).toEqual(['timeout']);
    const [plain, withNote] = await rows();
    expect(plain).toHaveLength(5);
    expect.soft(plain).toEqual(withNote);
    await view.getByRole('tab', { name: 'Timeout' }).press('Home');
    expect(await visible()).toEqual(['paths']);
  }, 600_000);

  it('keeps diagram tabs reachable across edits and responsive styles', async () => {
    const script = singleCard({
      title: 'Request paths',
      summary: 'Compare the paths, details and timeouts.',
      html: `<div class="gu-tabs">
        <div id="tab-bar"><button>Paths</button><button>Details</button><button>Timeouts</button></div>
        <section id="paths"><label for="path-filter">Path filter</label><input id="path-filter"></section>
        <section id="details"><label for="query">Filter</label><input id="query"></section>
        <section id="timeouts">Timeouts</section>
      </div>`,
      css: `#tab-bar { width: 160px; overflow-x: auto; flex-wrap: nowrap }
        #tab-bar > button { flex: none; width: 100px }
        @media (520px < width <= 600px) { #tab-bar > [role=tab]:first-child { display: none } }
        @media (420px < width <= 520px) {
          #tab-bar > button:first-child { transition: visibility 0s linear 200ms }
          #tab-bar > [role=tab]:first-child { visibility: hidden }
        }
        @media (max-width: 420px) { #tab-bar[role=tablist] { display: none } }`,
      javascript: `ui.on('query', 'input', function () {
        var count = ui.input('query').value.length;
        ui.html('tab-bar', '<button>Paths</button><button>Updated details (' + count + ')</button><button>Timeouts</button>');
      });`,
    });
    env = await startAcceptanceEnv({ mode: { kind: 'replay', script } });
    await env.startSession('Compare request paths and timeouts.');
    const { app, view } = await env.waitForCard(0);
    await env.waitForIdle();
    const visible = () =>
      view
        .locator('section:visible')
        .evaluateAll((panels) => panels.map((panel) => panel.id));
    const resizeCard = async (width: number) => {
      await app.locator('#view').evaluate((frame, width) => {
        (frame as HTMLIFrameElement).style.width = `${width}px`;
      }, width);
      await expect
        .poll(() => view.evaluate(() => window.innerWidth))
        .toBe(width);
    };

    await resizeCard(560);
    await expect.poll(visible).toEqual(['details']);
    const query = view.getByRole('textbox', { name: 'Filter', exact: true });
    await query.fill('queue');
    await view.getByRole('tab', { name: 'Updated details (5)' }).waitFor();
    expect(await visible()).toEqual(['details']);
    expect(await query.evaluate((input) => input.matches(':focus'))).toBe(true);

    const timeouts = view.getByRole('tab', { name: 'Timeouts' });
    // A DOM click has no implicit focus, like a native button click in Safari.
    await timeouts.evaluate((button) => (button as HTMLButtonElement).click());
    expect(await timeouts.evaluate((button) => button.matches(':focus'))).toBe(
      true,
    );
    await env.page.keyboard.press('Home');
    await expect.poll(visible).toEqual(['details']);

    // Move focus to a different panel while the tab bar is unavailable.
    await env.page.keyboard.press('End');
    await expect.poll(visible).toEqual(['timeouts']);
    await resizeCard(380);
    await expect.poll(visible).toEqual(['paths', 'details', 'timeouts']);
    await query.fill('smaller');
    await view.getByRole('button', { name: 'Updated details (7)' }).waitFor();
    expect(await visible()).toEqual(['paths', 'details', 'timeouts']);
    await resizeCard(760);
    await expect.poll(visible).toEqual(['details']);
    await env.page.keyboard.type('!');
    expect(await query.inputValue()).toBe('smaller!');
    await view.getByRole('tab', { name: 'Updated details (8)' }).waitFor();
    await view.getByRole('tab', { name: 'Paths' }).click();
    await expect.poll(visible).toEqual(['paths']);
    await env.page.keyboard.press('End');
    await expect.poll(visible).toEqual(['timeouts']);
    await expect
      .poll(() => view.locator('#tab-bar').evaluate((bar) => bar.scrollLeft))
      .toBeGreaterThan(0);
    await env.page.keyboard.press('Home');
    await expect.poll(visible).toEqual(['paths']);
    const tabBar = view.locator('#tab-bar');
    await tabBar.evaluate((bar) => {
      // Apply the fixture style just before the key reaches the renderer.
      bar.addEventListener(
        'keydown',
        () => {
          bar.style.overflowX = 'hidden';
        },
        { once: true },
      );
    });
    await env.page.keyboard.press('End');
    await expect.poll(visible).toEqual(['timeouts']);
    await expect
      .poll(() => tabBar.evaluate((bar) => bar.scrollLeft))
      .toBeGreaterThan(0);
    await tabBar.evaluate((bar) => {
      bar.style.removeProperty('overflow-x');
    });
    await env.page.keyboard.press('Home');
    await expect.poll(visible).toEqual(['paths']);
    await resizeCard(560);
    await expect.poll(visible).toEqual(['details']);
    await env.page.keyboard.press('End');
    await expect.poll(visible).toEqual(['timeouts']);

    await resizeCard(380);
    await expect.poll(visible).toEqual(['paths', 'details', 'timeouts']);
    const pathFilter = view.getByRole('textbox', { name: 'Path filter' });
    await pathFilter.fill('a');
    await resizeCard(560);
    await expect.poll(visible).toEqual(['paths', 'details', 'timeouts']);
    await env.page.keyboard.type('b');
    expect(await pathFilter.inputValue()).toBe('ab');
    await resizeCard(760);
    await expect.poll(visible).toEqual(['paths']);
    expect(await pathFilter.evaluate((input) => input.matches(':focus'))).toBe(
      true,
    );

    await timeouts.click();
    await resizeCard(380);
    await expect.poll(visible).toEqual(['paths', 'details', 'timeouts']);
    await pathFilter.focus();
    for (let index = 0; index < 3; index++) {
      await env.page.keyboard.press('Shift+Tab');
    }
    const pathsButton = view.getByRole('button', {
      name: 'Paths',
      exact: true,
    });
    expect(
      await pathsButton.evaluate((button) => button.matches(':focus')),
    ).toBe(true);
    await resizeCard(560);
    await expect.poll(visible).toEqual(['timeouts']);
    await expect
      .poll(() => timeouts.evaluate((button) => button.matches(':focus')))
      .toBe(true);
    await env.page.keyboard.press('Home');
    await expect.poll(visible).toEqual(['details']);

    await resizeCard(380);
    await expect.poll(visible).toEqual(['paths', 'details', 'timeouts']);
    await pathsButton.focus();
    await resizeCard(760);
    await expect.poll(visible).toEqual(['details']);
    expect(
      await view
        .getByRole('tab', { name: 'Paths' })
        .evaluate((button) => button.matches(':focus')),
    ).toBe(true);

    await timeouts.click();
    await resizeCard(380);
    await expect.poll(visible).toEqual(['paths', 'details', 'timeouts']);
    await pathsButton.focus();
    await resizeCard(480);
    await view
      .locator('#tab-bar > button')
      .first()
      .waitFor({ state: 'hidden' });
    await expect.poll(visible).toEqual(['timeouts']);
    await expect
      .poll(() => timeouts.evaluate((button) => button.matches(':focus')))
      .toBe(true);
    await env.page.keyboard.press('Home');
    await expect.poll(visible).toEqual(['details']);
  }, 600_000);

  it('expands panels when responsive transitions hide their tabs', async () => {
    const duration = 200;
    const script = singleCard({
      title: 'Request paths and limits',
      summary: 'Compare paths, timeouts, limits, and retries.',
      html: `<div class="gu-tabs">
        <div id="path-tabs"><button>Paths</button><button>Timeouts</button></div>
        <section id="paths">Paths</section><section id="timeouts">Timeouts</section>
      </div><div class="gu-tabs">
        <div id="limit-tabs"><button>Limits</button><button>Retries</button></div>
        <section id="limits">Limits</section><section id="retries">Retries</section>
      </div>`,
      css: `@media (max-width:420px) {
        #path-tabs > button, #limit-tabs {
          transition: opacity ${duration}ms, visibility 0s linear ${duration}ms;
        }
        #path-tabs > button, #limit-tabs[role=tablist] {
          opacity:0;
          visibility:hidden;
        }
      }`,
      javascript: '',
    });
    env = await startAcceptanceEnv({ mode: { kind: 'replay', script } });
    await env.startSession('Compare request paths and limits.');
    const { app, view } = await env.waitForCard(0);
    await env.waitForIdle();
    await view.getByRole('tab', { name: 'Timeouts' }).click();
    await view.getByRole('tab', { name: 'Retries' }).click();
    const visible = () =>
      view
        .locator('section:visible')
        .evaluateAll((panels) => panels.map((panel) => panel.id));
    expect(await visible()).toEqual(['timeouts', 'retries']);
    const frame = app.locator('#view');
    await frame.evaluate((element) => {
      (element as HTMLIFrameElement).style.width = '380px';
    });
    await expect
      .poll(visible)
      .toEqual(['paths', 'timeouts', 'limits', 'retries']);
    // This bar fades in again when the renderer restores its authored markup.
    await view.getByRole('button', { name: 'Retries' }).waitFor();
    await env.page.waitForTimeout(2 * duration);
    expect(await view.getByRole('tab').count()).toBe(0);
    expect(await visible()).toEqual(['paths', 'timeouts', 'limits', 'retries']);
    await frame.evaluate((element) => {
      (element as HTMLIFrameElement).style.width = '760px';
    });
    await expect.poll(visible).toEqual(['timeouts', 'retries']);
  }, 600_000);

  it('expands panels when responsive styles make the tab bars unusable', async () => {
    const groups = [
      'skipped',
      'transparent',
      'clipped',
      'outside-scroll-range',
    ];
    const script = singleCard({
      title: 'Diagram details',
      summary: 'Compare the paths and timeouts for each diagram.',
      html: groups
        .map(
          (group) => `<div class="gu-tabs">
            <div id="${group}"><button>Paths</button><button>Timeouts</button></div>
            <section id="${group}-paths">Paths</section>
            <section id="${group}-timeouts">Timeouts</section>
          </div>`,
        )
        .join(''),
      css: `#transparent { transition: opacity 180ms }
        #clipped { max-height: 60px; overflow: hidden; transition: max-height 180ms }
        #outside-scroll-range { width: 100px; overflow-x: auto; flex-wrap: nowrap }
        #outside-scroll-range > button { flex: none; width: 100px }
        @media (max-width: 420px) {
          #skipped { content-visibility: hidden }
          #transparent { opacity: 0; pointer-events: none }
          #clipped { max-height: 0 }
          #outside-scroll-range > button { transform: translateX(-250px) }
        }`,
      javascript: '',
    });
    env = await startAcceptanceEnv({ mode: { kind: 'replay', script } });
    await env.startSession('Compare request paths and timeouts.');
    const { app, view } = await env.waitForCard(0);
    await env.waitForIdle();
    const resize = (width: number) =>
      app.locator('#view').evaluate((frame, width) => {
        (frame as HTMLIFrameElement).style.width = `${width}px`;
      }, width);
    const visible = () =>
      view
        .locator('section:visible')
        .evaluateAll((panels) => panels.map((panel) => panel.id));

    await resize(760);
    await expect.poll(visible).toEqual(groups.map((group) => `${group}-paths`));
    await resize(380);
    await expect
      .poll(visible)
      .toEqual(
        groups.flatMap((group) => [`${group}-paths`, `${group}-timeouts`]),
      );
    await expect.poll(() => view.getByRole('tab').count()).toBe(0);
  }, 600_000);

  it.each([
    {
      style: 'a bar only reachable by keyboard',
      narrowCss: `#topics { overflow: hidden; flex-wrap: nowrap }
        #topics > button { transform: translateY(110%) }`,
    },
    {
      style: 'centered tabs beyond the scroll range',
      narrowCss: `#topics { justify-content: center; flex-wrap: nowrap; overflow-x: auto }
        #topics > button { min-width: 125px; white-space: nowrap }`,
    },
    {
      style: 'a tab clipped after a transition',
      narrowCss: `#topics { overflow-x: auto; flex-wrap: nowrap }
        #topics > button:first-child { transform: translateX(-500px); transition: transform 180ms }`,
    },
  ])(
    'keeps topics readable with $style',
    async ({ narrowCss }) => {
      const topics = [
        'Routing',
        'Connection retries',
        'Worker pool limits',
        'Timeout and cancellation',
        'Delivery acknowledgements',
      ];
      const script = singleCard({
        title: 'Delivery details',
        summary: 'Compare the settings for delivery.',
        html: `<div class="gu-tabs">
          <div id="topics">${topics.map((topic) => `<button>${topic}</button>`).join('')}</div>
          ${topics.map((topic) => `<section>${topic}</section>`).join('')}
        </div>`,
        css: `@media (max-width: 420px) { ${narrowCss} }`,
        javascript: '',
      });
      env = await startAcceptanceEnv({ mode: { kind: 'replay', script } });
      await env.startSession('Compare delivery settings.');
      const { app, view } = await env.waitForCard(0);
      await env.waitForIdle();
      const resize = (width: number) =>
        app.locator('#view').evaluate((frame, width) => {
          (frame as HTMLIFrameElement).style.width = `${width}px`;
        }, width);
      const visibleTopics = () =>
        view.locator('section:visible').allTextContents();
      await resize(760);
      await view.getByRole('tab', { name: topics[2] }).click();
      await expect.poll(visibleTopics).toEqual([topics[2]]);

      await resize(308);
      await expect.poll(visibleTopics).toEqual(topics);
      expect(await view.getByRole('tab').count()).toBe(0);

      await resize(760);
      await expect.poll(visibleTopics).toEqual([topics[2]]);
    },
    600_000,
  );

  it.each(['resize', 'an unrelated update'])(
    'keeps focus on a plain diagram button after %s',
    async (change) => {
      const script = singleCard({
        title: 'Request paths',
        summary: 'Compare paths, details and timeouts.',
        html: `<label for="filter">Filter</label><input id="filter">
        <div class="gu-tabs">
          <div id="tab-bar"><button id="paths-tab">Paths</button><button id="details-tab">Details</button><button>Timeouts</button></div>
          <section id="paths">Paths</section><section id="details">Details</section><section id="timeouts">Timeouts</section>
        </div><p id="note">Original note</p><button id="update">Update note</button>`,
        css: '@media (max-width: 420px) { #tab-bar[role=tablist] { display: none } }',
        javascript: `ui.on('update', 'click', function () { ui.text('note', 'Updated note'); });`,
      });
      env = await startAcceptanceEnv({ mode: { kind: 'replay', script } });
      await env.startSession('Compare request paths and timeouts.');
      const { app, view } = await env.waitForCard(0);
      await env.waitForIdle();
      const resize = (width: number) =>
        app.locator('#view').evaluate((frame, width) => {
          (frame as HTMLIFrameElement).style.width = `${width}px`;
        }, width);
      const visible = () =>
        view
          .locator('section:visible')
          .evaluateAll((panels) => panels.map((panel) => panel.id));
      if (change === 'resize') {
        await resize(760);
        await view.getByRole('tab', { name: 'Details' }).click();
        await resize(380);
        await expect.poll(visible).toEqual(['paths', 'details', 'timeouts']);
        expect(await view.locator('#details-tab:focus').count()).toBe(1);
        await resize(760);
        await view
          .getByRole('tab', { name: 'Details', selected: true })
          .waitFor();
        await env.page.keyboard.press('End');
        await expect.poll(visible).toEqual(['timeouts']);
      } else {
        await resize(380);
        await expect.poll(visible).toEqual(['paths', 'details', 'timeouts']);
        await view.getByRole('textbox', { name: 'Filter' }).focus();
        await env.page.keyboard.press('Tab');
        expect(await view.locator('#paths-tab:focus').count()).toBe(1);
        await view
          .getByRole('button', { name: 'Update note' })
          .evaluate((button) => {
            (button as HTMLButtonElement).click();
          });
        await view.getByText('Updated note').waitFor();
        expect(await view.locator('#paths-tab:focus').count()).toBe(1);
      }
    },
    600_000,
  );

  async function openDiagram(
    css: string,
    width = 760,
    labels = ['Paths', 'Timeouts'],
    extraHtml = '',
    legacyScroll = false,
  ) {
    const html =
      '<div class="gu-tabs"><div id="bar">' +
      labels.map((label) => `<button>${label}</button>`).join('') +
      '</div>' +
      labels
        .map(
          (label) => `<section id="${label.toLowerCase()}">${label}</section>`,
        )
        .join('') +
      '</div>' +
      extraHtml;
    const { outputFiles } = await build({
      stdin: {
        resolveDir: path.resolve(import.meta.dirname, '../..'),
        contents: `import { ViewSurface } from './integrations/generated-ui/src/app/surface.ts';
          class TestSurface extends ViewSurface {
            attach(doc, html, css) {
              if (${legacyScroll}) {
                for (let proto = doc.documentElement; proto; proto = Object.getPrototypeOf(proto)) {
                  Reflect.deleteProperty(proto, 'onscrollend');
                }
                doc.addEventListener('scrollend', (event) => event.stopImmediatePropagation(), true);
              }
              super.attach(doc, html, css);
            }
          }
          const frame = document.querySelector('iframe');
          const surface = new TestSurface(frame, () => {}, () => {});
          void surface.mount(${JSON.stringify(html)}, ${JSON.stringify(css)}).then(() => {
            frame.hidden = false;
            surface.fit();
          });`,
      },
      bundle: true,
      platform: 'browser',
      write: false,
    });
    const browser = await chromium.launch();
    onTestFinished(() => browser.close());
    const page = await browser.newPage({ hasTouch: true });
    await page.setContent(
      `<iframe hidden style="width:${width}px;height:100px;border:0"></iframe>`,
    );
    await page.addScriptTag({ content: outputFiles[0].text });
    await page.locator('iframe').waitFor();
    const view = page.frameLocator('iframe');
    await view.locator('#bar').waitFor({ state: 'attached' });
    return { page, view };
  }

  it('keeps clipped topics accessible without keyboard scrolling', async () => {
    const { page, view } = await openDiagram(
      '#bar {overflow:hidden;flex-wrap:nowrap} #bar button {flex:none;width:120px}',
      308,
      ['Paths', 'Retries', 'Workers', 'Limits', 'Delivery'],
    );
    const bar = view.locator('#bar');
    expect(await bar.evaluate((el) => getComputedStyle(el).overflowX)).toBe(
      'auto',
    );
    const box = (await bar.boundingBox())!;
    const input = await page.context().newCDPSession(page);
    await input.send('Input.synthesizeScrollGesture', {
      x: Math.round(box.x + box.width - 15),
      y: Math.round(box.y + box.height / 2),
      xDistance: -600,
      yDistance: 0,
      gestureSourceType: 'touch',
    });
    await expect
      .poll(() => bar.evaluate((el) => el.scrollLeft))
      .toBeGreaterThan(300);
    await view.getByRole('tab', { name: 'Delivery' }).tap();
    expect(await view.locator('section:visible').allTextContents()).toEqual([
      'Delivery',
    ]);
  }, 30_000);

  it('keeps tabs clickable after scrolling a tall frame', async () => {
    const { view } = await openDiagram(
      'html{overflow-x:hidden} body::before{content:"";display:block;height:5000px}',
    );
    const tab = view.getByRole('tab', { name: 'Timeouts' });
    await tab.scrollIntoViewIfNeeded();
    expect(
      await tab.evaluate((el) => el.ownerDocument.defaultView!.scrollY),
    ).toBeGreaterThan(0);
    await tab.click();
    expect(await view.locator('section:visible').allTextContents()).toEqual([
      'Timeouts',
    ]);
  }, 30_000);

  it.each(['transform: translateY(-120px)', 'position: fixed; bottom: -80px'])(
    'expands topics when a tall frame cannot scroll to the tab bar (%s)',
    async (position) => {
      const { view } = await openDiagram(
        `#bar { ${position} } #paths { min-height: 5000px }`,
      );
      expect(await view.locator('section:visible').allTextContents()).toEqual([
        'Paths',
        'Timeouts',
      ]);
    },
    30_000,
  );

  it.each([false, true])(
    'checks for covered tabs after the bar itself scrolls (legacy scroll: %s)',
    async (legacyScroll) => {
      const { page, view } = await openDiagram(
        `#bar { position: relative; overflow-x: auto; flex-wrap: nowrap; border: 4px solid transparent }
       #bar button { flex: none; width: 200px }
       #bar.covered::after { content: ""; position: absolute; inset: 0 auto 0 204px; width: 200px }`,
        308,
        ['Paths', 'Timeouts'],
        '',
        legacyScroll,
      );
      const bar = view.locator('#bar');
      await page.locator('iframe').evaluate(
        (frame, event) => {
          const doc = (frame as HTMLIFrameElement).contentDocument!;
          const element = doc.getElementById('bar')!;
          return new Promise<void>((resolve) => {
            element.addEventListener(event, () => resolve(), { once: true });
            element.scrollLeft = 102;
          });
        },
        legacyScroll ? 'scroll' : 'scrollend',
      );
      expect(await view.getByRole('tab').count()).toBe(2);
      const position = await bar.evaluate((element) => {
        element.classList.add('covered');
        element.scrollLeft = element.scrollWidth;
        return element.scrollLeft;
      });
      expect(position).toBeGreaterThan(102);
      await expect
        .poll(() => view.locator('section:visible').allTextContents())
        .toEqual(['Paths', 'Timeouts']);
    },
    30_000,
  );

  it.each([
    '#bar{position:relative} #bar::after{content:"";position:absolute;inset:0}',
    'body::before{content:"";display:block;height:5000px} #bar{position:relative} #bar::after{content:"";position:absolute;inset:0}',
    '#bar{clip-path:inset(50% 0)}',
    '#bar{width:145px;overflow:clip;flex-wrap:nowrap;transform:scale(.5)} #bar button{flex:none;width:160px}',
    '#bar > button:last-child { pointer-events: none }',
    '#bar{position:relative} #bar::before{content:"";position:absolute;z-index:1;inset:0 auto 0 0;width:43px}' +
      '#bar[role=tablist] > button:first-child{animation:paint 240ms 3s both}' +
      '@keyframes paint{from{opacity:1;color:#333}to{opacity:1;color:#a30}}',
  ])(
    'expands topics when the browser cannot hit the tabs with %s',
    async (css) => {
      const { view } = await openDiagram(css);
      await view.locator('#bar').scrollIntoViewIfNeeded();
      await expect
        .poll(() => view.locator('section:visible').allTextContents())
        .toEqual(['Paths', 'Timeouts']);
    },
    30_000,
  );

  it.each([
    [
      '@keyframes fade{from{opacity:0}} .gu-tabs{animation:fade 180ms 60ms both}',
      '',
    ],
    [
      '@keyframes fade{from{opacity:0}} #bar[role=tablist]{animation:fade 180ms 60ms both}',
      '',
    ],
    [
      '#bar {opacity:1;transition:opacity 180ms 60ms} @starting-style {#bar {opacity:0}}',
      '',
    ],
    [
      `#cover { position: absolute; z-index: 2; inset: 0 0 auto; height: 66px; animation: leave 180ms 180ms both }
       @keyframes leave { to { transform: translateY(-100%) } }`,
      '<div id="cover">Loading</div>',
    ],
  ])(
    'enables diagram tabs when an entrance effect finishes (%s)',
    async (css, extraHtml) => {
      const { view } = await openDiagram(
        css,
        760,
        ['Paths', 'Timeouts'],
        extraHtml,
      );
      await view.getByRole('tab', { name: 'Timeouts' }).tap({ timeout: 4000 });
      expect(await view.locator('section:visible').allTextContents()).toEqual([
        'Timeouts',
      ]);
    },
    30_000,
  );

  it.each([false, true])(
    'restores focus after a responsive tab entrance only if the user stays (clicked away: %s)',
    async (clickedAway) => {
      const timing = clickedAway ? '600ms 300ms' : '180ms 60ms';
      const { page, view } = await openDiagram(
        `@media (max-width:600px) { #bar[role=tablist] { animation: fade ${timing} both } }
         @keyframes fade { from { opacity: 0 } }`,
        760,
        ['Paths', 'Timeouts'],
        '<p id="note">Read this note</p>',
      );
      await view.getByRole('tab', { name: 'Paths' }).focus();
      await page.keyboard.press('ArrowRight');
      expect(
        await view.getByRole('tab', { selected: true }).textContent(),
      ).toBe('Timeouts');
      await page.locator('iframe').evaluate((frame) => {
        const element = frame as HTMLIFrameElement;
        const bar = element.contentDocument!.getElementById('bar')!;
        bar.addEventListener(
          'animationstart',
          () => bar.setAttribute('data-fading', ''),
          { once: true },
        );
        bar.addEventListener(
          'animationend',
          () => bar.setAttribute('data-faded', ''),
          { once: true },
        );
        element.style.width = '560px';
      });
      if (clickedAway) {
        await view.locator('#bar[data-fading] > button:last-child').focus();
        await view.locator('#note').click();
        expect(await view.locator('#bar button:focus').count()).toBe(0);
      }
      await view.locator('#bar[data-faded] [aria-selected=true]').waitFor();
      expect(
        await view.locator('#bar [aria-selected=true]:focus').count(),
      ).toBe(clickedAway ? 0 : 1);
      await page.keyboard.press('ArrowLeft');
      expect(await view.locator('section:visible').allTextContents()).toEqual([
        clickedAway ? 'Timeouts' : 'Paths',
      ]);
    },
    30_000,
  );

  it.each(['fade', 'narrow'])(
    'ends both tab animations when their lower rows are clipped (%s)',
    async (effect) => {
      const narrowing = effect === 'narrow';
      const labels = narrowing
        ? ['Paths', 'Timeouts']
        : ['Paths', 'Retries', 'Workers', 'Limits', 'Delivery'];
      const css = narrowing
        ? `@media (max-width:600px) {
             .gu-tabs > div { max-height: 44px; overflow: hidden }
             .gu-tabs > div > button { flex: none; width: 120px; height: 44px }
             .gu-tabs > [role=tablist] { animation: narrow 600ms both }
             #bar[role=tablist] { animation-duration: 200ms }
           }
           @keyframes narrow { from { width: 480px } to { width: 200px } }`
        : `@media (max-width:420px) {
             .gu-tabs > div { max-height: 44px; overflow: hidden }
             .gu-tabs > div > button { min-width: 140px }
             .gu-tabs > [role=tablist] { animation: fade 180ms 60ms linear both }
           }
           @keyframes fade { from { opacity: 0 } }`;
      const { page, view } = await openDiagram(
        css,
        760,
        labels,
        '<div class="gu-tabs"><div id="other">' +
          labels.map((label) => `<button>${label}</button>`).join('') +
          '</div>' +
          labels.map((label) => `<section>${label}</section>`).join('') +
          '</div>',
      );
      await view.locator('#other[role=tablist]').waitFor();
      const running = await page.locator('iframe').evaluate(
        async (frame, width) => {
          const element = frame as HTMLIFrameElement;
          const doc = element.contentDocument!;
          const finished = Array.from(
            doc.querySelectorAll('#bar,#other'),
            (bar) =>
              new Promise<void>((resolve) => {
                bar.addEventListener('animationend', () => resolve(), {
                  once: true,
                });
              }),
          );
          element.style.width = `${width}px`;
          await Promise.all(finished);
          await new Promise(requestAnimationFrame);
          return doc
            .getAnimations()
            .some(
              (animation) =>
                animation.pending || animation.playState === 'running',
            );
        },
        narrowing ? 560 : 308,
      );
      expect(running).toBe(false);
      expect(await view.getByRole('tab').count()).toBe(0);
      expect(await view.locator('section:visible').allTextContents()).toEqual([
        ...labels,
        ...labels,
      ]);
    },
    30_000,
  );

  it('restores the neighboring tabs when a bar finishes narrowing', async () => {
    const { page, view } = await openDiagram(
      `body { display: flex }
       .gu-tabs:first-child { flex: none }
       .gu-tabs:last-child { flex: 1; min-width: 0 }
       #bar { width: 160px }
       #neighbor { display: flex; flex-wrap: wrap; max-height: 44px; overflow: hidden }
       #neighbor button { flex: none; width: 120px }
       @media (max-width:600px) { #bar { animation: make-room 220ms 180ms both } }
       @keyframes make-room { from { width: 360px } }`,
      760,
      ['Paths', 'Timeouts'],
      '<div class="gu-tabs"><div id="neighbor"><button>Routes</button><button>Retries</button></div><section>Routes</section><section>Retries</section></div>',
    );
    await view.getByRole('tab', { name: 'Routes', selected: true }).waitFor();
    await page.locator('iframe').evaluate((frame) => {
      const element = frame as HTMLIFrameElement;
      const doc = element.contentDocument!;
      const bar = doc.getElementById('bar')!;
      const neighbor = doc.getElementById('neighbor')!;
      bar.addEventListener('animationstart', () => {
        if (!neighbor.hasAttribute('role'))
          bar.setAttribute('data-neighbor-clipped', '');
      });
      element.style.width = '560px';
    });
    await view.locator('#bar[data-neighbor-clipped]').waitFor();
    await view.getByRole('tab', { name: 'Retries' }).tap({ timeout: 4000 });
    expect(
      await view.locator('#neighbor ~ section:visible').allTextContents(),
    ).toEqual(['Retries']);
  }, 30_000);

  it('clears a canceled tab role when the entrance leaves the bar hidden', async () => {
    const { page, view } = await openDiagram(
      `#bar[role=tablist] { opacity: 0; animation: fade 240ms 2s both }
       #bar[role=tablist]:hover { animation: none }
       #disabled-bar[role=tablist] { animation: fade 240ms 2s both }
       @keyframes fade { from { opacity: 0 } to { opacity: 1 } }`,
      760,
      ['Paths', 'Timeouts'],
      '<div class="gu-tabs"><div id="disabled-bar"><button disabled>Disabled</button></div><section>Details</section></div>',
    );
    await view.locator('#bar[role=tablist]').waitFor();
    expect(await view.locator('#disabled-bar').getAttribute('role')).toBeNull();
    await page.locator('iframe').evaluate((frame) => {
      const bar = (frame as HTMLIFrameElement).contentDocument!.getElementById(
        'bar',
      )!;
      bar.addEventListener('animationcancel', () =>
        bar.setAttribute('data-canceled', ''),
      );
    });
    await view.locator('#bar').hover();
    await view.locator('#bar[data-canceled]:not([role=tablist])').waitFor();
    expect(
      await view
        .locator('#bar')
        .evaluate((bar) => getComputedStyle(bar).opacity),
    ).toBe('1');
  }, 30_000);

  it('enables diagram tabs after a responsive fade-in', async () => {
    const { page, view } = await openDiagram(
      `#bar { opacity: 1; transform: translateY(0); transition: opacity 100ms 100ms, transform 100ms 600ms }
       #other { transition: opacity 150ms }
       @media (max-width: 420px) { #bar { opacity: 0; transform: translateY(-120px) } }
       @media (width > 420px) { #other[role=tablist] { opacity: 0 } }`,
      380,
      ['Paths', 'Timeouts'],
      `<div class="gu-tabs"><div id="other"><button>Details</button><button>Limits</button></div>
        <section>Details</section><section>Limits</section></div>`,
    );
    expect(await view.locator('section:visible').allTextContents()).toEqual([
      'Paths',
      'Timeouts',
      'Details',
    ]);
    await page.locator('iframe').evaluate((frame) => {
      const doc = (frame as HTMLIFrameElement).contentDocument!;
      const bar = doc.getElementById('other')!;
      const observer = new MutationObserver((changes) => {
        if (changes.some((change) => change.oldValue === null))
          bar.setAttribute('data-reactivated', 'true');
      });
      observer.observe(bar, {
        attributeFilter: ['role'],
        attributeOldValue: true,
      });
      (frame as HTMLIFrameElement).style.width = '760px';
    });
    const timeouts = view.getByRole('tab', { name: 'Timeouts' });
    await timeouts.waitFor({ timeout: 4000 });
    expect(await view.locator('section:visible').allTextContents()).toEqual([
      'Paths',
      'Details',
      'Limits',
    ]);
    expect(
      await view.locator('#other').getAttribute('data-reactivated'),
    ).toBeNull();
    await timeouts.tap();
    expect(
      await view.locator('#bar ~ section:visible').allTextContents(),
    ).toEqual(['Timeouts']);
  }, 30_000);

  it.each([
    'opacity',
    'background-color',
    'keyframe',
    'keyframe with badge transition',
  ])(
    'restores tabs after canceling the %s effect',
    async (property) => {
      const repeatResize = property === 'opacity';
      const keyframe = property.startsWith('keyframe');
      const badgeTransition = property === 'keyframe with badge transition';
      const transition = repeatResize
        ? 'opacity 550ms 900ms'
        : 'opacity 150ms 250ms, background-color 1600ms';
      const css = keyframe
        ? `@keyframes fade { from { opacity: 0 } }
           @keyframes badge-fade { from { opacity: 0.4 } }
           #bar { opacity: 1; animation: fade 550ms 180ms both }
           #badge { ${badgeTransition ? 'transition: opacity 3s' : 'animation: badge-fade 3s both'} }
           @media (max-width: 420px) { #bar { opacity: 0; animation: none } #badge { opacity: 0.4; animation: none } }
           #bar:hover { animation: none }`
        : `#bar { opacity: 1; background-color: #eef6ff; transition: ${transition} }
           @media (max-width: 420px) { #bar { opacity: 0; background-color: #fff } }
           #bar:hover { transition-property: ${repeatResize ? 'none' : 'opacity'} }`;
      const { page, view } = await openDiagram(css, 380);
      await page.locator('iframe').evaluate((frame, property) => {
        const element = frame as HTMLIFrameElement;
        const doc = element.contentDocument!;
        const bar = doc.getElementById('bar')!;
        if (property.startsWith('keyframe')) {
          const badge = doc.createElement('span');
          badge.id = 'badge';
          badge.textContent = ' New';
          badge.setAttribute('aria-hidden', 'true');
          bar.lastElementChild!.append(badge);
          badge.getBoundingClientRect();
        }
        bar.addEventListener('transitionrun', (event) => {
          if (event.propertyName === 'opacity')
            bar.setAttribute('data-fade-started', '');
        });
        bar.addEventListener('transitioncancel', (event) => {
          if (event.propertyName === property)
            bar.setAttribute('data-effect-canceled', '');
        });
        bar.addEventListener('animationcancel', () => {
          bar.setAttribute('data-effect-canceled', '');
        });
        element.style.width = property === 'opacity' ? '560px' : '760px';
      }, property);
      if (repeatResize) {
        await view
          .locator('#bar[data-fade-started]')
          .waitFor({ timeout: 4000 });
        await page.locator('iframe').evaluate((frame) => {
          (frame as HTMLIFrameElement).style.width = '760px';
        });
      }
      await page.waitForFunction((onlyFade) => {
        const frame = document.querySelector('iframe')!;
        const bar = frame.contentDocument!.getElementById('bar')!;
        const opacity = Number(
          frame.contentWindow!.getComputedStyle(bar).opacity,
        );
        return onlyFade ? opacity > 0.2 && opacity < 0.8 : opacity === 1;
      }, repeatResize || keyframe);
      if (keyframe)
        expect(await view.locator('#bar').getAttribute('role')).toBeNull();
      await view.locator('#bar > button:last-child').hover();
      await view
        .locator('#bar[data-effect-canceled]')
        .waitFor({ timeout: 4000 });
      if (keyframe) {
        expect(await view.locator('#bar').getAttribute('role')).toBe('tablist');
        expect(
          await view
            .locator('#badge')
            .evaluate((badge) =>
              badge
                .getAnimations()
                .some((animation) => animation.playState === 'running'),
            ),
        ).toBe(true);
      }
      await view
        .getByRole('tab', { name: 'Timeouts' })
        .click({ timeout: 4000 });
      expect(await view.locator('section:visible').allTextContents()).toEqual([
        'Timeouts',
      ]);
    },
    30_000,
  );

  it('restores the selected topic after a same-width HTML redraw fades in', async () => {
    const topics = (id: string) =>
      `<div id="${id}"><button id="${id}-paths">Paths</button><button>Timeouts</button></div>
       <section id="paths">Paths</section><section id="timeouts">Timeouts</section>`;
    const script = singleCard({
      title: 'Request topics',
      summary: 'Compare paths and timeouts.',
      html: `<button id="refresh">Refresh topics</button>
        <button id="refresh-labels">Refresh labels</button>
        <button id="refresh-one">Refresh one topic</button>
        <button id="refresh-keyframe">Refresh animated topic</button>
        <button id="refresh-delayed">Refresh delayed topic</button>
        <button id="refresh-role">Refresh role-styled topic</button>
        <button id="refresh-role-labels">Refresh role-styled labels</button>
        <button id="refresh-entrance">Refresh fading bar</button>
        <button id="refresh-hidden">Hide one topic</button>
        <button id="update-note">Update note</button>
        <p id="note">Note unchanged.</p>
        <div class="gu-tabs" id="topics">${topics('original-bar')}</div>`,
      css: `#new-bar, #new-bar > button { opacity: 1; transition: opacity 150ms 160ms }
        #partial-bar > button:last-child { opacity: 1; transition: opacity 150ms 3s }
        #partial-bar:hover > button:last-child { transition: none }
        #keyframe-bar > button:last-child, #role-bar[role=tablist] > button:last-child { animation: label-fade 180ms 160ms both }
        #role-bar[role=tablist] > button:last-child:not([id]) { animation: label-slide 180ms 2s both }
        #entrance-bar[role=tablist] { animation: label-fade 180ms 1s both }
        #delayed-bar > button:last-child { animation: label-fade 180ms 5s both }
        #delayed-bar:hover > button:last-child { animation: none }
        @keyframes label-fade { from { opacity: 0 } }
        @keyframes label-slide { from { opacity: 0; transform: translateY(100%) } }
        #hidden-bar > button:last-child { opacity: 0 }
        #hidden-bar > button:last-child[role=tab]::after { content: '*'; opacity: 1; transition: opacity 250ms }
        @starting-style {
          #new-bar, #new-bar > button, #partial-bar > button:last-child { opacity: 0 }
          #hidden-bar > button:last-child[role=tab]::after { opacity: 0 }
        }`,
      javascript: `ui.on('refresh', 'click', function () {
        ui.html('topics', ${JSON.stringify(topics('new-bar'))});
      });
      ui.on('refresh-labels', 'click', function () {
        ui.html('new-bar', '<button>Updated paths</button><button>Updated timeouts</button>');
      });
      ui.on('refresh-one', 'click', function () {
        ui.html('topics', ${JSON.stringify(topics('partial-bar'))});
      });
      ui.on('refresh-keyframe', 'click', function () {
        ui.html('topics', ${JSON.stringify(topics('keyframe-bar'))});
      });
      ui.on('refresh-delayed', 'click', function () {
        ui.html('topics', ${JSON.stringify(topics('delayed-bar'))});
      });
      ui.on('refresh-role', 'click', function () {
        ui.html('topics', ${JSON.stringify(topics('role-bar'))});
      });
      ui.on('refresh-role-labels', 'click', function () {
        ui.html('role-bar', '<button>Updated paths</button><button id="role-refreshed-timeouts">Updated timeouts</button>');
      });
      ui.on('refresh-entrance', 'click', function () {
        ui.html('topics', ${JSON.stringify(topics('entrance-bar'))});
      });
      ui.on('refresh-hidden', 'click', function () {
        ui.html('topics', ${JSON.stringify(topics('hidden-bar'))});
      });
      ui.on('update-note', 'click', function () {
        ui.html('partial-bar-paths', 'Paths <strong>2</strong>');
        ui.text('note', 'Note updated.');
      });`,
    });
    env = await startAcceptanceEnv({ mode: { kind: 'replay', script } });
    await env.startSession('Compare paths and timeouts.');
    const { app, view } = await env.waitForCard(0);
    await env.waitForIdle();
    await view.getByRole('tab', { name: 'Timeouts' }).click();
    await view.getByRole('button', { name: 'Refresh topics' }).click();
    const bar = view.locator('#new-bar');
    await bar
      .getByRole('tab', { name: 'Timeouts', selected: true })
      .waitFor({ timeout: 4000 });
    await bar.getByRole('tab', { name: 'Paths' }).click();
    expect(await view.locator('section:visible').allTextContents()).toEqual([
      'Paths',
    ]);
    await view.getByRole('button', { name: 'Refresh labels' }).click();
    await bar
      .getByRole('tab', { name: 'Updated paths', selected: true })
      .waitFor({ timeout: 4000 });
    await bar.getByRole('tab', { name: 'Updated timeouts' }).click();
    expect(await view.locator('section:visible').allTextContents()).toEqual([
      'Timeouts',
    ]);
    await app.locator('#view').evaluate((frame) => {
      const doc = (frame as HTMLIFrameElement).contentDocument!;
      const note = doc.getElementById('note')!;
      for (const type of ['transitionrun', 'transitioncancel'] as const) {
        doc.addEventListener(type, (event) => {
          const label = event.target as Element;
          if (
            label.parentElement?.id === 'partial-bar' &&
            event.propertyName === 'opacity'
          )
            note.setAttribute(`data-${type}`, '');
        });
      }
      doc.addEventListener('animationend', (event) => {
        const label = event.target as Element;
        if (
          ['label-fade', 'label-slide'].includes(event.animationName) &&
          label.parentElement
        )
          note.setAttribute(
            `data-${label.id || label.parentElement.id}-finished`,
            '',
          );
      });
      for (const type of ['animationstart', 'animationcancel'] as const) {
        doc.addEventListener(type, (event) => {
          const id = (event.target as Element).parentElement?.id;
          if (id === 'delayed-bar' || id === 'role-bar')
            note.setAttribute(`data-${id}-${type}`, '');
        });
      }
    });
    await view.getByRole('button', { name: 'Refresh one topic' }).click();
    await view.locator('#note[data-transitionrun]').waitFor({ timeout: 4000 });
    await view.getByRole('button', { name: 'Update note' }).click();
    await view.getByText('Note updated.').waitFor({ timeout: 4000 });
    await view.locator('#partial-bar > button:first-child').hover();
    await view
      .locator('#note[data-transitioncancel]')
      .waitFor({ timeout: 4000 });
    await view
      .locator('#partial-bar')
      .getByRole('tab', { name: 'Timeouts', selected: true })
      .waitFor({ timeout: 4000 });
    expect(await view.locator('section:visible').allTextContents()).toEqual([
      'Timeouts',
    ]);
    await view.getByRole('button', { name: 'Refresh animated topic' }).click();
    await view
      .locator('#note[data-keyframe-bar-finished]')
      .waitFor({ timeout: 4000 });
    await view
      .locator('#keyframe-bar')
      .getByRole('tab', { name: 'Timeouts', selected: true })
      .waitFor({ timeout: 4000 });
    expect(await view.locator('section:visible').allTextContents()).toEqual([
      'Timeouts',
    ]);
    await view.getByRole('button', { name: 'Refresh delayed topic' }).click();
    const delayed = view.locator('#delayed-bar');
    await delayed.locator('button:first-child').hover();
    await view
      .locator('#note[data-delayed-bar-animationcancel]')
      .waitFor({ timeout: 4000 });
    expect(
      await view.locator('#note[data-delayed-bar-animationstart]').count(),
    ).toBe(0);
    await delayed.getByRole('tab', { name: 'Paths' }).click({ timeout: 4000 });
    expect(await view.locator('section:visible').allTextContents()).toEqual([
      'Paths',
    ]);
    await delayed.getByRole('tab', { name: 'Timeouts' }).click();
    await view
      .getByRole('button', { name: 'Refresh role-styled topic' })
      .click();
    const fadingTab = view
      .locator('#role-bar')
      .getByRole('tab', { name: 'Timeouts', selected: true });
    await fadingTab.waitFor({ timeout: 4000 });
    expect(
      await fadingTab.evaluate((tab) => {
        const box = tab.getBoundingClientRect();
        return {
          opacity: getComputedStyle(tab).opacity,
          outsideBar:
            (box.top + box.bottom) / 2 >=
            tab.parentElement!.getBoundingClientRect().bottom,
        };
      }),
    ).toEqual({ opacity: '0', outsideBar: true });
    await fadingTab.press('End');
    await view
      .locator('#note[data-role-bar-finished]')
      .waitFor({ timeout: 4000 });
    expect(
      await view.locator('#note[data-role-bar-animationcancel]').count(),
    ).toBe(0);
    await fadingTab.waitFor({ timeout: 4000 });
    expect(await view.locator('section:visible').allTextContents()).toEqual([
      'Timeouts',
    ]);
    await fadingTab.press('ArrowLeft');
    expect(await view.locator('section:visible').allTextContents()).toEqual([
      'Paths',
    ]);
    await view
      .locator('#role-bar')
      .getByRole('tab', { name: 'Timeouts' })
      .click();
    await view
      .getByRole('button', { name: 'Refresh role-styled labels' })
      .click();
    await view
      .locator('#note[data-role-refreshed-timeouts-finished]')
      .waitFor({ timeout: 4000 });
    await view
      .locator('#role-bar')
      .getByRole('tab', { name: 'Updated timeouts', selected: true })
      .waitFor({ timeout: 4000 });
    expect(await view.locator('section:visible').allTextContents()).toEqual([
      'Timeouts',
    ]);
    await view.getByRole('button', { name: 'Refresh fading bar' }).click();
    const enteringBar = view.locator('#entrance-bar[role=tablist]');
    await enteringBar.waitFor({ timeout: 4000 });
    expect(await view.locator('section:visible').allTextContents()).toEqual([
      'Paths',
      'Timeouts',
    ]);
    await view.locator('#note[data-entrance-bar-finished]').waitFor();
    await enteringBar
      .getByRole('tab', { name: 'Timeouts', selected: true })
      .waitFor();
    await enteringBar.getByRole('tab', { name: 'Paths' }).click();
    expect(await view.locator('section:visible').allTextContents()).toEqual([
      'Paths',
    ]);
    await enteringBar.getByRole('tab', { name: 'Timeouts' }).click();
    await view.getByRole('button', { name: 'Hide one topic' }).click();
    await view
      .locator('#hidden-bar')
      .getByRole('tab', { name: 'Paths', selected: true })
      .waitFor({ timeout: 4000 });
    expect(await view.locator('section:visible').allTextContents()).toEqual([
      'Paths',
    ]);
  }, 600_000);

  it.each([false, true])(
    'restores clipped tabs and the focused panel after staggered fades (hover: %s)',
    async (onHover) => {
      const { page, view } = await openDiagram(
        `#bar { display: flex; flex-wrap: nowrap; overflow: hidden }
       #bar button { flex: none; width: 120px }
       #bar, #editor button { opacity: 1; transition: opacity 100ms 100ms }
       #editor button:last-child { transition-delay: 500ms }
       ${onHover ? '#editor:not(:hover) button:last-child { opacity: 0 }' : ''}
       @media (max-width: 420px) { #bar, #editor button { opacity: 0 } }`,
        380,
        ['Paths', 'Timeouts', 'Workers', 'Limits', 'Delivery'],
        `<div class="gu-tabs"><div id="editor"><button>Overview</button><button>Filter</button></div>
        <section>Overview</section><section><input id="query" aria-label="Search"></section></div>`,
      );
      const query = view.getByRole('textbox', { name: 'Search' });
      await query.focus();
      await page.locator('iframe').evaluate((frame) => {
        (frame as HTMLIFrameElement).style.width = '460px';
      });
      await view.getByRole('tab', { name: 'Paths' }).waitFor({ timeout: 4000 });
      expect(
        await view
          .locator('#bar')
          .evaluate((el) => getComputedStyle(el).overflowX),
      ).toBe('auto');
      if (onHover) {
        const editor = view.locator('#editor');
        await expect
          .poll(() =>
            editor
              .locator('button')
              .first()
              .evaluate((button) => getComputedStyle(button).opacity),
          )
          .toBe('1');
        await editor.hover();
      }
      await view
        .getByRole('tab', { name: 'Filter', selected: true })
        .waitFor({ timeout: 4000 });
      expect(await query.evaluate((input) => input.matches(':focus'))).toBe(
        true,
      );
    },
    30_000,
  );

  it('restores the other tabs after a temporarily unavailable tab fades out', async () => {
    const { page, view } = await openDiagram(
      `#bar button:last-child { opacity: 1; transition: opacity 180ms 200ms }
       @media (max-width: 420px) { #bar button:last-child { opacity: 0; pointer-events: none } }`,
      760,
      ['Paths', 'Details', 'Timeouts'],
    );
    await page.locator('iframe').evaluate((frame) => {
      (frame as HTMLIFrameElement).style.width = '380px';
    });
    const visible = () => view.locator('section:visible').allTextContents();
    await expect.poll(visible).toEqual(['Paths', 'Details', 'Timeouts']);
    await view.getByRole('tab', { name: 'Details' }).tap({ timeout: 4000 });
    expect(await visible()).toEqual(['Details']);
  }, 30_000);

  it.each([false, true])(
    'selects a visible tab after the selected label finishes fading out (another group: %s)',
    async (anotherGroup) => {
      const { page, view } = await openDiagram(
        `@media (max-width:600px) { #bar button:last-child { animation: leave 180ms 60ms both } }
         @keyframes leave { to { opacity: 0 } }`,
        760,
        ['Paths', 'Limits', 'Timeouts'],
        anotherGroup
          ? '<div class="gu-tabs"><div><button disabled>Other</button></div><section>Other</section></div>'
          : '',
      );
      await view.getByRole('tab', { name: 'Timeouts' }).click();
      await page.locator('iframe').evaluate((frame) => {
        (frame as HTMLIFrameElement).style.width = '560px';
      });
      await view
        .getByRole('tab', { name: 'Paths', selected: true })
        .waitFor({ timeout: 4000 });
      await page.keyboard.press('ArrowRight');
      expect(await view.locator('section:visible').allTextContents()).toEqual(
        anotherGroup ? ['Limits', 'Other'] : ['Limits'],
      );
    },
    30_000,
  );

  it.each(['button', 'bar', 'color transition', 'same checkbox'])(
    'restores tabs after an editing transition (%s)',
    async (variant) => {
      const hideBar = variant === 'bar';
      const sameCheckbox = variant === 'same checkbox';
      const withColor = variant === 'color transition' || sameCheckbox;
      const colorStyles = withColor
        ? `#editor { transition: opacity 180ms 250ms }
           #editor button { color: #444; transition: color 800ms, opacity 100ms }
           #editor[role=tablist] button { color: #245ea5 }
           @media (max-width: 420px) { #editor { opacity: 0 } }`
        : '';
      const firstInput =
        variant === 'color transition'
          ? '<label>First filter <input id="first-filter"></label>'
          : '';
      const { page, view } = await openDiagram(
        `#editor, #editor button:last-child { opacity: 1; transition: opacity 180ms }
       body:has(#filter:focus${sameCheckbox ? ':checked' : ''}) ${hideBar ? '#editor' : '#editor button:last-child'} { opacity: ${hideBar ? 0 : 0.5}; pointer-events: none }
       ${colorStyles}`,
        withColor ? 380 : 760,
        ['Paths', 'Timeouts'],
        `<div class="gu-tabs"><div id="editor"><button>Overview</button><button>Details</button></div>
        <section>${firstInput}<label>Filter <input id="filter" ${sameCheckbox ? 'type="checkbox"' : ''}></label></section><section id="details">Details</section></div>
        <button id="done">Done</button>`,
      );
      const filter = view.getByRole(sameCheckbox ? 'checkbox' : 'textbox', {
        name: 'Filter',
        exact: true,
      });
      if (withColor) {
        const editor = sameCheckbox
          ? filter
          : view.getByRole('textbox', { name: 'First filter' });
        await editor.focus();
        await page.locator('iframe').evaluate((frame) => {
          (frame as HTMLIFrameElement).style.width = '760px';
        });
        await view.getByRole('tab', { name: 'Overview' }).waitFor();
        expect(
          await view
            .locator('#editor')
            .evaluate((bar) =>
              bar
                .getAnimations({ subtree: true })
                .some(
                  (animation) =>
                    'transitionProperty' in animation &&
                    animation.transitionProperty === 'color',
                ),
            ),
        ).toBe(true);
      }
      if (sameCheckbox) await filter.press('Space');
      else await filter.focus();
      await view.locator('#details').waitFor();
      if (sameCheckbox) await filter.press('Tab');
      else await view.getByRole('button', { name: 'Done' }).click();
      await view.getByRole('tab', { name: 'Details' }).click({ timeout: 4000 });
      expect(
        await view.locator('#editor ~ section:visible').allTextContents(),
      ).toEqual(['Details']);
    },
    30_000,
  );

  it.each([
    `#bar { opacity: 1; transition: opacity 160ms 180ms }
     @media (max-width: 420px) { #bar { opacity: 0 } }
     #bar[role=tablist] button:first-child { animation: accent 290ms both }
     @keyframes accent { from { opacity: 0.7 } }`,
    `#bar { visibility: visible; transition: visibility 180ms 80ms }
     @media (max-width: 420px) { #bar { visibility: hidden } }
     @media (min-width: 421px) { #bar[role=tablist] { animation: accent 180ms 60ms both } }
     @keyframes accent { from { opacity: 0 } }`,
  ])(
    'restores tabs after editing following a completed role animation (%s)',
    async (entranceCss) => {
      const { page, view } = await openDiagram(
        `${entranceCss}
         #bar button:last-child { transition: opacity 150ms }
         body:has(#filter:focus) #bar button:last-child { opacity: 0.55; pointer-events: none }`,
        380,
        ['Paths', 'Timeouts'],
        '<label>Filter <input id="filter"></label><button id="done">Done</button>',
      );
      await page.locator('iframe').evaluate((frame) => {
        const element = frame as HTMLIFrameElement;
        const bar = element.contentDocument!.getElementById('bar')!;
        bar.addEventListener('animationend', (event) => {
          if (event.animationName === 'accent')
            bar.setAttribute('data-animation-ended', '');
        });
        element.style.width = '760px';
      });
      await view
        .locator('#bar[role=tablist][data-animation-ended]')
        .waitFor({ timeout: 4000 });
      const filter = view.getByRole('textbox', { name: 'Filter' });
      await filter.focus();
      const visible = () =>
        view.locator('#bar ~ section:visible').allTextContents();
      await expect.poll(visible).toEqual(['Paths', 'Timeouts']);
      await filter.press('Tab');
      expect(await view.locator('#done:focus').count()).toBe(1);
      await view
        .getByRole('tab', { name: 'Timeouts' })
        .click({ timeout: 4000 });
      expect(await visible()).toEqual(['Timeouts']);
    },
    30_000,
  );

  it.each(['before', 'after'])(
    'restores the only enabled tab when its fade is canceled %s the start',
    async (phase) => {
      const { page, view } = await openDiagram(
        `#bar { border: 2px solid transparent; transition: border-top-color 110ms }
         body:has(#filter:focus) #bar { border-top-color: #a30 }
         body:has(#filter:focus) #bar > button:first-child { animation: edit-fade 850ms 1200ms both }
         body:has(#filter:focus) #bar:hover > button:first-child { animation: none }
         @keyframes edit-fade { from { opacity: 0 } }`,
        760,
        ['Paths', 'Timeouts'],
        '<label>Filter <input id="filter"></label>',
      );
      await page.locator('iframe').evaluate((frame) => {
        const doc = (frame as HTMLIFrameElement).contentDocument!;
        const bar = doc.getElementById('bar')!;
        (bar.lastElementChild as HTMLButtonElement).disabled = true;
        doc
          .getElementById('paths')!
          .append(doc.getElementById('filter')!.parentElement!);
        for (const type of [
          'transitionend',
          'animationstart',
          'animationcancel',
        ] as const) {
          bar.addEventListener(type, () =>
            bar.setAttribute(`data-${type}`, ''),
          );
        }
      });
      const bar = view.locator('#bar');
      await bar.getByRole('tab', { name: 'Paths', selected: true }).waitFor();
      await view.getByRole('textbox', { name: 'Filter' }).focus();
      const event = phase === 'before' ? 'transitionend' : 'animationstart';
      await view
        .locator(`#bar:not([role=tablist])[data-${event}]`)
        .waitFor({ timeout: 4000 });
      await bar.getByRole('button', { name: 'Paths' }).hover();
      await view
        .locator('#bar[role=tablist][data-animationcancel]')
        .waitFor({ timeout: 4000 });
      expect((await bar.getAttribute('data-animationstart')) !== null).toBe(
        phase === 'after',
      );
      expect(await view.locator('#timeouts').isVisible()).toBe(false);
      expect(await view.locator('#filter:focus').count()).toBe(1);
    },
    30_000,
  );

  it('stops retrying when a tab role starts another transition', async () => {
    const { page, view } = await openDiagram(
      `#bar button:last-child { transition: opacity 160ms, pointer-events 160ms allow-discrete }
       body:has(#limit:checked) #bar[role=tablist] button:last-child { opacity: 0.55; pointer-events: none }`,
      760,
      ['Paths', 'Timeouts'],
      '<label><input type="checkbox" id="limit">Limit navigation</label>',
    );
    const activations = await page.locator('iframe').evaluate((frame) => {
      const doc = (frame as HTMLIFrameElement).contentDocument!;
      const bar = doc.getElementById('bar')!;
      return new Promise<number>((resolve) => {
        let count = 0;
        const observer = new MutationObserver((changes) => {
          count += changes.filter((change) => change.oldValue === null).length;
        });
        observer.observe(bar, {
          attributeFilter: ['role'],
          attributeOldValue: true,
        });
        doc.getElementById('limit')!.click();
        setTimeout(() => {
          observer.disconnect();
          resolve(count);
        }, 1000);
      });
    });
    expect(activations).toBeLessThanOrEqual(1);
    expect(await view.locator('#bar').getAttribute('role')).toBeNull();
    expect(await view.locator('section:visible').allTextContents()).toEqual([
      'Paths',
      'Timeouts',
    ]);
  }, 30_000);

  it('retries when a later transition moves the tab bar into view', async () => {
    const { page, view } = await openDiagram(
      `#bar { opacity: 1; transform: translateY(-120px); transition: opacity 180ms, transform 180ms }
       @media (max-width: 420px) { #bar { opacity: 0 } }
       body:has(#uncover:checked) #bar { transform: translateY(0) }`,
      380,
      ['Paths', 'Timeouts'],
      '<label><input type="checkbox" id="uncover">Show tabs</label>',
    );
    await page.locator('iframe').evaluate((frame) => {
      const element = frame as HTMLIFrameElement;
      const bar = element.contentDocument!.getElementById('bar')!;
      return new Promise<void>((resolve) => {
        bar.addEventListener('transitionend', () => resolve(), { once: true });
        element.style.width = '760px';
      });
    });
    expect(await view.locator('section:visible').allTextContents()).toEqual([
      'Paths',
      'Timeouts',
    ]);
    await view.getByRole('checkbox', { name: 'Show tabs' }).check();
    await view.getByRole('tab', { name: 'Timeouts' }).tap({ timeout: 4000 });
    expect(await view.locator('section:visible').allTextContents()).toEqual([
      'Timeouts',
    ]);
  }, 30_000);

  it('releases touch focus when the tab bar is skipped at a narrow width', async () => {
    const { page, view } = await openDiagram(
      '@media (max-width: 420px) { #bar { content-visibility: hidden } }',
    );
    const timeouts = view.getByRole('tab', { name: 'Timeouts' });
    await timeouts.tap();
    await expect
      .poll(() => timeouts.evaluate((tab) => tab.matches(':focus')))
      .toBe(true);
    await view.locator('section#timeouts:visible').waitFor();
    await page.locator('iframe').evaluate((frame) => {
      (frame as HTMLIFrameElement).style.width = '380px';
    });
    await expect
      .poll(() =>
        view
          .locator('section:visible')
          .evaluateAll((panels) => panels.map((panel) => panel.id)),
      )
      .toEqual(['paths', 'timeouts']);
    expect(await view.getByRole('tab').count()).toBe(0);
    expect(await view.locator('#bar button:focus').count()).toBe(0);
  }, 30_000);

  it.each(['resize', 'redraw'])(
    'keeps the Web Shell composer focused after a diagram %s',
    async (change) => {
      const buttons = (details: string) =>
        `<button id="paths-tab">Paths</button><button id="details-tab">${details}</button><button id="timeouts-tab">Timeouts</button>`;
      const script = singleCard({
        title: 'Request paths and timeouts',
        summary: 'Compare paths, details, and timeouts.',
        html: `<div class="gu-tabs">
          <div id="focus-tabs">${buttons('Details')}</div>
          <section id="paths">Paths</section><section id="details">Details</section>
          <section id="timeouts">Timeouts</section>
        </div><button id="redraw">Redraw</button>`,
        css: `@media (max-width: 420px) { #focus-tabs[role=tablist] { display: none } }
          @media (420px < width <= 600px) { #paths-tab[role=tab]:not(:focus) { visibility: hidden } }
          @media (420px < width <= 500px) { #timeouts-tab[role=tab] { display: none } }`,
        javascript: `ui.on('redraw', 'click', function () {
          ui.html('focus-tabs', ${JSON.stringify(buttons('Updated details'))});
        });`,
      });
      env = await startAcceptanceEnv({ mode: { kind: 'replay', script } });
      await env.startSession('Compare request paths and timeouts.');
      const { app, view } = await env.waitForCard(0);
      await env.waitForIdle();
      const resize = async (width: number) => {
        await app.locator('#view').evaluate((frame, width) => {
          (frame as HTMLIFrameElement).style.width = `${width}px`;
        }, width);
        await expect
          .poll(() => view.evaluate(() => window.innerWidth))
          .toBe(width);
      };
      const composer = env.page.locator(
        '[data-web-shell-composer-editor] .cm-content',
      );
      await resize(760);
      await view.getByRole('tab', { name: 'Timeouts' }).click();
      await resize(380);
      await view.getByRole('button', { name: 'Paths' }).focus();
      await resize(560);
      await expect
        .poll(() =>
          view
            .locator('#paths-tab')
            .evaluate((button) => button.matches('[role=tab]:focus')),
        )
        .toBe(true);

      await composer.click();
      await env.page.keyboard.type('keep');
      if (change === 'resize') {
        await resize(480);
        await view.locator('section#details:visible').waitFor();
      } else {
        await view
          .getByRole('button', { name: 'Redraw' })
          .evaluate((button) => {
            (button as HTMLButtonElement).click();
          });
        await view.getByRole('tab', { name: 'Updated details' }).waitFor();
      }
      expect(
        await composer.evaluate((editor) => editor.matches(':focus')),
      ).toBe(true);
      await env.page.keyboard.type(' typing');
      expect(await composer.textContent()).toBe('keep typing');

      const selectedTab = view.locator('button[role=tab][aria-selected=true]');
      // A click can arrive without moving focus into the view first.
      await selectedTab.evaluate((button) =>
        (button as HTMLButtonElement).click(),
      );
      await expect
        .poll(() => selectedTab.evaluate((button) => button.matches(':focus')))
        .toBe(true);
    },
    600_000,
  );

  it('keeps topics readable after fitting, redrawing and a runtime error', async () => {
    const results = `<div class="gu-tabs">
      <div><button>Paths</button><button>Timeouts</button></div>
      <section id="paths">Paths</section>
      <section id="timeouts"><button id="run">Run</button></section>
    </div>`;
    const script = singleCard({
      title: 'Filtered paths',
      summary: 'Filter results by topic.',
      html: `<input id="filter"><div id="results">${results}</div>
        <div class="gu-tabs">
          <div id="bar"><button>A</button><button>B</button></div>
          <section style="min-height:240px">A</section><section id="last">B</section>
        </div>`,
      css: '@media (min-height:200px) { #bar[role=tablist] { display:none } }',
      javascript: `ui.on('filter', 'input', function () {
        ui.html('results', ${JSON.stringify(results)}.replace('Run', 'Run filter'));
      });
      ui.on('run', 'click', function () { ui.text('missing', 'error'); });`,
    });
    env = await startAcceptanceEnv({ mode: { kind: 'replay', script } });
    await env.startSession('Filter request paths and timeouts.');
    const { app, view } = await env.waitForCard(0);
    await env.waitForIdle();
    await view.locator('#last').waitFor();
    await view.getByRole('tab', { name: 'Timeouts' }).click();
    await view.locator('#filter').fill('a');
    await view.getByRole('button', { name: 'Run filter' }).click();
    await app.locator('#status[data-state=error]').waitFor();
    expect(await view.evaluate(() => document.body.inert)).toBe(true);
    expect(await view.locator('section:visible').count()).toBe(4);
  }, 600_000);

  it('bill splitter', async () => {
    const result = await run('bill', billSplitterReplay, (e) =>
      runBillSplitter(e, BILL_SPLITTER_PROMPT),
    );
    expect(statusMap([result])).toEqual(EXPECTED.bill);
    expect(result.viewErrors).toBe(0);
  }, 600_000);

  it('checklist', async () => {
    const result = await run('checklist', checklistReplay, (e) =>
      runChecklist(e, CHECKLIST_PROMPT),
    );
    expect(statusMap([result])).toEqual(EXPECTED.checklist);
    expect(result.viewErrors).toBe(0);
  }, 600_000);

  it('activity form', async () => {
    const result = await run('form', activityFormReplay, (e) =>
      runActivityForm(e, ACTIVITY_FORM_PROMPT),
    );
    expect(statusMap([result])).toEqual(EXPECTED.form);
    expect(result.viewErrors).toBe(0);
  }, 600_000);

  it('comparator', async () => {
    const result = await run('comparator', comparatorReplay, (e) =>
      runComparator(e, {
        initial: COMPARATOR_PROMPT,
        support: COMPARATOR_SUPPORT_PROMPT,
        reset: COMPARATOR_RESET_PROMPT,
      }),
    );
    expect(statusMap([result])).toEqual(EXPECTED.comparator);
    expect(result.viewErrors).toBe(0);
  }, 900_000);

  it('exports at the reference seat limit and rejects seats above it', async () => {
    env = await startAcceptanceEnv({
      mode: { kind: 'replay', script: comparatorReplay },
    });
    await env.startSession(COMPARATOR_PROMPT);
    const { view } = await env.waitForCard(0);
    await env.waitForIdle();
    const seats = view.locator('#seats');
    const exportButton = view.locator('#export');

    await setValue(view, 'seats', '500');
    await seats.blur();
    await expect
      .poll(() => text(view, 'selected'), { timeout: 5_000 })
      .toContain('500 seats');
    await exportButton.scrollIntoViewIfNeeded();
    await waitForStill(exportButton);
    const [file] = await Promise.all([
      env.page.waitForEvent('download', { timeout: 5_000 }),
      exportButton.click(),
    ]);
    expect(file.suggestedFilename()).toBe('plans.csv');

    await setValue(view, 'seats', '501');
    await seats.blur();
    await expect
      .poll(() => text(view, 'selected'), { timeout: 5_000 })
      .toBe('Seats must be a whole number from 1 to 500.');
    await waitForStill(exportButton);
    await Promise.all([
      expect(
        env.page.waitForEvent('download', { timeout: 2_000 }),
      ).rejects.toBeInstanceOf(errors.TimeoutError),
      exportButton.click(),
    ]);
  }, 600_000);
});

/**
 * Baseline on main, 2026-11. Every check passes: the checklist keeps its items
 * through saved view state (stage 6), the bill splitter's copy and the
 * comparator's export go through the host, and the comparator's follow-ups
 * revise the earlier card (stage 8).
 */
const EXPECTED: Record<string, Record<string, string>> = {
  bill: {
    'bill.called-tool': 'pass',
    'bill.defaults': 'pass',
    'bill.scenario': 'pass',
    'bill.conserves-cents': 'pass',
    'bill.fair-rounding': 'pass',
    'bill.chart-updates': 'pass',
    'bill.rejects-invalid': 'pass',
    'bill.copies-current': 'pass',
    'bill.reset': 'pass',
    'bill.edits-start-no-turn': 'pass',
  },
  checklist: {
    'checklist.called-tool': 'pass',
    'checklist.empty-state': 'pass',
    'checklist.add': 'pass',
    'checklist.check-and-filter': 'pass',
    'checklist.delete': 'pass',
    'checklist.repeated-undo': 'pass',
    'checklist.edit': 'pass',
    'checklist.persists-after-reload': 'pass',
    'checklist.persists-after-reopen': 'pass',
    'checklist.save-acknowledged': 'pass',
    'checklist.isolated-across-sessions': 'pass',
  },
  form: {
    'form.called-tool': 'pass',
    'form.edits-start-no-turn': 'pass',
    'form.first-click-submits': 'pass',
    'form.one-submission': 'pass',
    'form.submits-every-field': 'pass',
    'form.reports-acceptance': 'pass',
    'form.answer-uses-values': 'pass',
  },
  comparator: {
    'comparator.called-tool': 'pass',
    'comparator.monthly-vs-payment': 'pass',
    'comparator.support-totals': 'pass',
    'comparator.keeps-choices': 'pass',
    'comparator.extends-existing-card': 'pass',
    'comparator.exports-current-csv': 'pass',
    'comparator.reset-via-follow-up': 'pass',
  },
};
