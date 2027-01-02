/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { JSDOM } from 'jsdom';
import postcss, { type Rule } from 'postcss';
import { describe, expect, it } from 'vitest';

function hoverRules(relativePath: string, fragment: string): Rule[] {
  const root = postcss.parse(
    readFileSync(fileURLToPath(new URL(relativePath, import.meta.url)), 'utf8'),
  );
  const found: Rule[] = [];
  root.walkRules((rule) => {
    if (
      rule.selectors.some((selector) => {
        const normalized = selector.replace(/\s+/g, ' ');
        return normalized.includes(fragment) && normalized.includes(':hover');
      })
    ) {
      found.push(rule);
    }
  });
  return found;
}

it('keeps the workflow ring at 9px and freezes it in documents', () => {
  const source = readFileSync(
    new URL('./WorkflowExecutionView.module.css', import.meta.url),
    'utf8',
  );
  const root = postcss.parse(source);
  const normalized = (selector: string) =>
    selector
      .replace(/\s+/g, ' ')
      .trim()
      .replace(/:global\(([^()]*)\)/g, '$1');
  const extraSizeProps = new Set([
    'min-width',
    'min-height',
    'max-width',
    'max-height',
    'inline-size',
    'block-size',
    'min-inline-size',
    'min-block-size',
    'max-inline-size',
    'max-block-size',
    'scale',
    'zoom',
    'transform',
    'translate',
    'padding',
    'padding-top',
    'padding-right',
    'padding-bottom',
    'padding-left',
    'padding-inline',
    'padding-block',
    'padding-inline-start',
    'padding-inline-end',
    'padding-block-start',
    'padding-block-end',
    'border-width',
    'border-top-width',
    'border-right-width',
    'border-bottom-width',
    'border-left-width',
  ]);

  const dom = new JSDOM(
    '<!doctype html><html><head></head><body></body></html>',
  );
  const { document } = dom.window;
  const getComputedStyle = dom.window.getComputedStyle.bind(dom.window);
  const style = document.createElement('style');
  style.textContent = `.animate-spin { animation: spin 1s linear infinite; }\n${source.replace(/:global\(([^()]*)\)/g, '$1')}`;
  document.head.appendChild(style);
  const mount = (mode: 'interactive' | 'document') => {
    const host = document.createElement('div');
    host.setAttribute('data-transcript-render-mode', mode);
    host.innerHTML =
      '<div class="root" data-plan-interactive><div class="workbench"><div class="canvas"><button type="button" class="node" data-status="running" data-workflow-dispatch="dispatch-2" data-path-emphasis="active" aria-pressed="true"><span class="nodeState"><svg class="animate-spin [animation-duration:1.15s] motion-reduce:animate-none runningRing" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke-width="1.7" data-running-ring="" aria-hidden="true"><circle cx="12" cy="12" r="9" stroke="currentColor" stroke-opacity="0.22"></circle><path d="M4.206 16.5a9 9 0 0 1 12.294-12.294" stroke="currentColor" stroke-linecap="round"></path></svg></span><span class="nodeCopy"><strong>Review</strong></span></button></div></div></div>';
    document.body.appendChild(host);
    const ring = host.querySelector('svg')!;
    const ancestors: Element[] = [];
    for (let el = ring.parentElement; el; el = el.parentElement) {
      ancestors.push(el);
    }
    return { host, ring, ancestors };
  };
  const documentView = mount('document');
  const interactiveView = mount('interactive');
  const parseSelector = (selector: string) =>
    normalized(selector).replace(
      /:(?:hover|focus-visible|focus-within|focus|active|visited)\b/g,
      '',
    );
  const matchesAny = (selector: string, targets: Element[]) => {
    try {
      return targets.some((target) => target.matches(selector));
    } catch {
      return false;
    }
  };
  try {
    expect(getComputedStyle(documentView.ring).width).toBe('9px');
    expect(getComputedStyle(documentView.ring).height).toBe('9px');
    expect(getComputedStyle(documentView.ring).animation).toBe('none');
    expect(getComputedStyle(interactiveView.ring).width).toBe('9px');
    expect(getComputedStyle(interactiveView.ring).height).toBe('9px');
    expect(getComputedStyle(interactiveView.ring).animation).toBe(
      'spin 1s linear infinite',
    );
    const rings = [documentView.ring, interactiveView.ring];
    const ancestors = [...documentView.ancestors, ...interactiveView.ancestors];
    root.walkRules((rule) => {
      for (const selector of rule.selectors) {
        const parsed = parseSelector(selector);
        if (parsed.includes('::')) continue;
        const onRing = matchesAny(parsed, rings);
        const onAncestor = matchesAny(parsed, ancestors);
        if (!onRing && !onAncestor) continue;
        rule.walkDecls((decl) => {
          if (onRing) {
            if (decl.prop === 'width' || decl.prop === 'height') {
              if (
                parsed === '.nodeState svg' &&
                decl.value === '12px' &&
                rule.parent === root &&
                !decl.important
              ) {
                return;
              }
              expect(decl.value).toBe('9px');
            } else if (extraSizeProps.has(decl.prop)) {
              expect(
                extraSizeProps.has(decl.prop),
                `${decl.prop}: ${decl.value} cannot size the workflow ring`,
              ).toBe(false);
            }
            if (decl.prop === 'animation' || decl.prop === 'animation-name') {
              expect(decl.value).toBe('none');
            }
          } else if (
            decl.prop === 'animation' ||
            decl.prop === 'animation-name'
          ) {
            expect(decl.value).toBe('none');
          }
        });
      }
    });
  } finally {
    documentView.host.remove();
    interactiveView.host.remove();
    style.remove();
    dom.window.close();
  }
});

describe('Workflow toolbar disabled hover contracts', () => {
  it('suppresses hover highlight on aria-disabled toolbar buttons in both stylesheets', () => {
    const executionRules = hoverRules(
      './WorkflowExecutionView.module.css',
      '.toolbarActions button',
    );
    expect(executionRules.length).toBeGreaterThan(0);
    for (const rule of executionRules) {
      expect(rule.selector).toContain("[aria-disabled='true']");
    }

    const taskRules = hoverRules(
      './TasksStatusMessage.module.css',
      '.actionButton',
    );
    expect(taskRules.length).toBeGreaterThan(0);
    for (const rule of taskRules) {
      expect(rule.selector).toContain("[aria-disabled='true']");
    }
  });
});
