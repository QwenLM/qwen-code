// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import postcss from 'postcss';
import { act, createRef } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../../i18n';
import {
  ContextUsageRingButton,
  type ContextUsageRingButtonProps,
} from './ContextUsageRingButton';

function declarationsFor(
  sheet: postcss.Root,
  mediaQuery: string,
  selector: string,
): Record<string, string> {
  const merged: Record<string, string> = {};
  sheet.walkAtRules('media', (atRule) => {
    if (!atRule.params.includes(mediaQuery)) return;
    atRule.walkRules((rule) => {
      if (!rule.selectors.includes(selector)) return;
      rule.walkDecls((decl) => {
        merged[decl.prop] = decl.value;
      });
    });
  });
  return merged;
}

function topLevelDeclarationsFor(
  sheet: postcss.Root,
  selector: string,
): Record<string, string> {
  const merged: Record<string, string> = {};
  sheet.walkRules((rule) => {
    if (rule.parent !== sheet || !rule.selectors.includes(selector)) return;
    rule.walkDecls((decl) => {
      merged[decl.prop] = decl.value;
    });
  });
  return merged;
}

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const roots: Root[] = [];

afterEach(async () => {
  await act(async () => roots.splice(0).forEach((root) => root.unmount()));
  document.body.replaceChildren();
  vi.useRealTimers();
});

async function mount(props: ContextUsageRingButtonProps) {
  const host = document.createElement('div');
  document.body.append(host);
  const ref = createRef<HTMLButtonElement>();
  const root = createRoot(host);
  roots.push(root);
  const render = (next: ContextUsageRingButtonProps) =>
    act(async () => {
      root.render(
        <I18nProvider language="en">
          <ContextUsageRingButton ref={ref} {...next} />
        </I18nProvider>,
      );
    });
  await render(props);
  return {
    host,
    ref,
    render,
    button: () => ref.current!,
  };
}

describe('ContextUsageRingButton', () => {
  it('forwards the Radix anchor ref and spread props to the native button', async () => {
    const onClick = vi.fn();
    const onPointerMove = vi.fn();
    const h = await mount({
      pct: 34.3,
      known: true,
      className: 'tool-btn',
      onClick,
      onPointerMove,
      'aria-haspopup': 'dialog',
      'aria-expanded': false,
    });

    expect(h.ref.current).toBeInstanceOf(HTMLButtonElement);
    expect(h.button().type).toBe('button');
    expect(h.button().className).toContain('tool-btn');
    expect(h.button().className).toContain('contextUsageBtn');
    expect(h.button().hasAttribute('data-hide-during-mobile-voice')).toBe(true);
    expect(h.button().hasAttribute('data-web-shell-context-usage')).toBe(true);
    expect(h.button().getAttribute('aria-haspopup')).toBe('dialog');
    expect(h.button().getAttribute('aria-expanded')).toBe('false');
    expect(h.button().getAttribute('aria-label')).toBe('34.3% context used');
    expect(h.button().textContent).toBe('34.3%');
    expect(
      h.button().querySelector('[data-level]')?.getAttribute('data-level'),
    ).toBe('normal');

    await act(async () => {
      h.button().dispatchEvent(
        new MouseEvent('pointermove', { bubbles: true }),
      );
      h.button().click();
    });
    expect(onPointerMove).toHaveBeenCalledOnce();
    expect(onClick).toHaveBeenCalledOnce();
  });

  it('preserves disabled behavior and the unknown label', async () => {
    const h = await mount({ pct: 0, known: false, disabled: true });
    expect(h.button().disabled).toBe(true);
    expect(h.button().getAttribute('aria-label')).toBe('Context Usage');
    expect(h.button().textContent).toBe('');
  });

  it('shows the compressing state on the ring, text, and accessibility hooks', async () => {
    const h = await mount({
      pct: 84.2,
      known: true,
      compressing: true,
    });

    expect(h.button().getAttribute('aria-busy')).toBe('true');
    expect(h.button().getAttribute('data-compressing')).toBe('true');
    expect(h.button().getAttribute('aria-label')).toBe('Compressing context');
    expect(h.button().textContent).toBe('Compressing…');
    expect(h.button().querySelector('svg')?.getAttribute('class')).toContain(
      'contextRingSpinner',
    );
    expect(h.button().hasAttribute('data-just-compressed')).toBe(false);
  });

  it.each([['completed'], ['compressed']] as const)(
    'highlights the ring for 1.5s after a %s compression',
    async (resultKind) => {
      vi.useFakeTimers();
      const h = await mount({
        pct: 84.2,
        known: true,
        compressing: true,
      });
      await h.render({
        pct: 21.5,
        known: true,
        compressing: false,
        resultKind,
      });
      expect(h.button().hasAttribute('data-compressing')).toBe(false);
      expect(h.button().getAttribute('data-just-compressed')).toBe('true');

      await act(async () => vi.advanceTimersByTimeAsync(1499));
      expect(h.button().getAttribute('data-just-compressed')).toBe('true');
      await act(async () => vi.advanceTimersByTimeAsync(1));
      expect(h.button().hasAttribute('data-just-compressed')).toBe(false);
    },
  );

  it('does not highlight after a failed compression', async () => {
    const h = await mount({ pct: 84.2, known: true, compressing: true });
    await h.render({
      pct: 84.2,
      known: true,
      compressing: false,
      resultKind: 'failed',
    });
    expect(h.button().hasAttribute('data-just-compressed')).toBe(false);
    expect(h.button().getAttribute('aria-label')).toBe('84.2% context used');
  });

  it('pins spinner motion and reduced-motion fallbacks in its stylesheet', () => {
    const css = readFileSync(
      resolve(__dirname, 'ContextUsageRingButton.module.css'),
      'utf8',
    );
    const sheet = postcss.parse(css);
    const reduceMotion = 'prefers-reduced-motion: reduce';
    expect(
      topLevelDeclarationsFor(sheet, '.contextRingSpinner')['animation'],
    ).toContain('contextRingSpin');
    expect(
      declarationsFor(sheet, reduceMotion, '.contextRingSpinner')['animation'],
    ).toBe('none');
    expect(
      declarationsFor(sheet, reduceMotion, '.contextRingValue')['transition'],
    ).toBe('none');
    expect(
      declarationsFor(
        sheet,
        reduceMotion,
        ".contextUsageBtn[data-just-compressed='true'] .contextRingValue",
      )['transition'],
    ).toBe('none');
    expect(css).toContain('@keyframes contextRingSpin');
    expect(css).toContain(
      ':global([data-web-shell-mobile-composer]) .contextUsageBtn',
    );
    expect(
      topLevelDeclarationsFor(sheet, '.contextUsagePercentage')['font-size'],
    ).toBe('var(--web-shell-text-xs, 12px)');
  });

  it('keeps the percentage visibility rule inside the 521px container query and the ChatEditor container', () => {
    const css = readFileSync(
      resolve(__dirname, 'ContextUsageRingButton.module.css'),
      'utf8',
    );
    const sheet = postcss.parse(css);
    let visibilityRuleFound = false;
    sheet.walkAtRules('supports', (supportsRule) => {
      if (!supportsRule.params.includes('container-type: inline-size')) return;
      supportsRule.walkAtRules('container', (containerRule) => {
        if (!containerRule.params.includes('min-width: 521px')) return;
        containerRule.walkRules((rule) => {
          if (!rule.selectors.includes('.contextUsagePercentage')) return;
          rule.walkDecls('display', (decl) => {
            if (decl.value === 'inline') visibilityRuleFound = true;
          });
        });
      });
    });
    expect(visibilityRuleFound).toBe(true);

    const chatSheet = postcss.parse(
      readFileSync(resolve(__dirname, '../ChatEditor.module.css'), 'utf8'),
    );
    let containerTypeFound = false;
    chatSheet.walkDecls('container-type', (decl) => {
      if (decl.value === 'inline-size') containerTypeFound = true;
    });
    expect(containerTypeFound).toBe(true);
  });
});
