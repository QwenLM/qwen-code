// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it } from 'vitest';
import { I18nProvider, type WebShellLanguage } from '../../i18n';
import { Dialog, DialogContent, DialogFooter } from './dialog';

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | undefined;
let container: HTMLDivElement | undefined;

function render(language: WebShellLanguage) {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => {
    root!.render(
      <I18nProvider language={language}>
        <Dialog open>
          <DialogContent>
            Body
            <DialogFooter showCloseButton />
          </DialogContent>
        </Dialog>
      </I18nProvider>,
    );
  });
  return container;
}

afterEach(() => {
  if (root) act(() => root!.unmount());
  container?.remove();
  root = undefined;
  container = undefined;
});

describe('Dialog i18n', () => {
  it('translates the close labels in Chinese', () => {
    render('zh-CN');
    const content = document.body.querySelector('[data-slot="dialog-content"]');
    expect(content).not.toBeNull();
    const srOnly = content!.querySelector('.sr-only');
    expect(srOnly?.textContent).toBe('关闭');
    const footerButton = document.body.querySelector(
      '[data-slot="dialog-footer"] button',
    );
    expect(footerButton?.textContent).toBe('关闭');
  });

  it('keeps the English close labels', () => {
    render('en');
    const content = document.body.querySelector('[data-slot="dialog-content"]');
    expect(content!.querySelector('.sr-only')?.textContent).toBe('Close');
    const footerButton = document.body.querySelector(
      '[data-slot="dialog-footer"] button',
    );
    expect(footerButton?.textContent).toBe('Close');
  });
});
