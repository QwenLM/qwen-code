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
  const topLevelRule = (selector: string) => {
    const values: Record<string, string> = {};
    root.walkRules((rule) => {
      if (rule.parent !== root || rule.selector !== selector) return;
      rule.walkDecls((decl) => {
        values[decl.prop] = decl.value;
      });
    });
    return values;
  };
  expect(topLevelRule('.nodeState .runningRing')).toMatchObject({
    width: '9px',
    height: '9px',
  });
  expect(
    topLevelRule(
      ":global([data-transcript-render-mode='document']) .runningRing",
    ).animation,
  ).toBe('none');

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
      '<button class="node" data-status="running"><span class="nodeState"><svg class="animate-spin runningRing" data-running-ring="" aria-hidden="true"><circle></circle><path></path></svg></span></button>';
    document.body.appendChild(host);
    return { host, ring: host.querySelector('svg')! };
  };
  const documentView = mount('document');
  const interactiveView = mount('interactive');
  try {
    expect(getComputedStyle(documentView.ring).width).toBe('9px');
    expect(getComputedStyle(documentView.ring).height).toBe('9px');
    expect(getComputedStyle(documentView.ring).animation).toBe('none');
    expect(getComputedStyle(interactiveView.ring).width).toBe('9px');
    expect(getComputedStyle(interactiveView.ring).height).toBe('9px');
    expect(getComputedStyle(interactiveView.ring).animation).toBe(
      'spin 1s linear infinite',
    );
    root.walkRules((rule) => {
      for (const selector of rule.selectors) {
        const normalizedSelector = normalized(selector);
        const mentionsRing =
          normalizedSelector.includes('runningRing') ||
          normalizedSelector.includes('data-running-ring');
        let matches = false;
        try {
          matches =
            documentView.ring.matches(normalizedSelector) ||
            interactiveView.ring.matches(normalizedSelector);
        } catch {
          matches = false;
        }
        if (!mentionsRing && !matches) continue;
        rule.walkDecls((decl) => {
          if (decl.prop === 'width' || decl.prop === 'height') {
            if (
              normalizedSelector === '.nodeState svg' &&
              decl.value === '12px'
            ) {
              return;
            }
            expect(decl.value).toBe('9px');
          }
          if (decl.prop === 'animation' || decl.prop === 'animation-name') {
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
