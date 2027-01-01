// @vitest-environment jsdom
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it } from 'vitest';
import { I18nProvider, type WebShellLanguage } from '../../i18n';
import {
  Breadcrumb,
  BreadcrumbEllipsis,
  BreadcrumbItem,
  BreadcrumbList,
} from './breadcrumb';

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | undefined;
let container: HTMLDivElement | undefined;

function render(language: WebShellLanguage) {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  const ui: ReactNode = (
    <I18nProvider language={language}>
      <Breadcrumb>
        <BreadcrumbList>
          <BreadcrumbItem>
            <BreadcrumbEllipsis />
          </BreadcrumbItem>
        </BreadcrumbList>
      </Breadcrumb>
    </I18nProvider>
  );
  act(() => root!.render(ui));
  return container;
}

afterEach(() => {
  if (root) act(() => root!.unmount());
  container?.remove();
  root = undefined;
  container = undefined;
});

describe('Breadcrumb i18n', () => {
  it('labels the nav and ellipsis in Chinese', () => {
    const view = render('zh-CN');
    expect(view.querySelector('nav')?.getAttribute('aria-label')).toBe(
      '面包屑导航',
    );
    expect(view.querySelector('.sr-only')?.textContent).toBe('更多');
  });

  it('keeps the English labels', () => {
    const view = render('en');
    expect(view.querySelector('nav')?.getAttribute('aria-label')).toBe(
      'breadcrumb',
    );
    expect(view.querySelector('.sr-only')?.textContent).toBe('More');
  });
});
