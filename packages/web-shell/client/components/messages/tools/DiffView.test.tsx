// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it } from 'vitest';
import { I18nProvider, type WebShellLanguage } from '../../../i18n';
import { DiffView } from './DiffView';

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const diff = `--- a/file.txt
+++ b/file.txt
@@ -1 +1 @@
-old line
+new line
`;

let root: Root | undefined;
let container: HTMLDivElement | undefined;

function render(language: WebShellLanguage) {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => {
    root!.render(
      <I18nProvider language={language}>
        <DiffView diff={diff} />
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

describe('DiffView i18n', () => {
  it('labels the diff region in Chinese', () => {
    const view = render('zh-CN');
    expect(
      view.querySelector('[tabindex="0"]')?.getAttribute('aria-label'),
    ).toBe('文件差异');
  });

  it('keeps the English label', () => {
    const view = render('en');
    expect(
      view.querySelector('[tabindex="0"]')?.getAttribute('aria-label'),
    ).toBe('File diff');
  });
});
