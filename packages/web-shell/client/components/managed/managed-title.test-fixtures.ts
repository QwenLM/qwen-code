import { act } from 'react';
import { expect, it } from 'vitest';

export function registerManagedTitleTest(
  renderHeader: (target: HTMLElement) => Promise<HTMLDivElement>,
) {
  it('does not turn the home header title into the daemon session rename', async () => {
    // The chat header's inline title rename targets the daemon session; the
    // managed home renders the same header for a managed Session, so its
    // title must stay outside that rename.
    const target = document.createElement('div');
    document.body.appendChild(target);
    try {
      const container = await renderHeader(target);
      expect(
        container.querySelector('[data-testid="chat-context-header"]'),
      ).not.toBeNull();
      expect(container.querySelector('[data-web-shell-pane-title]')).toBeNull();
      const title = [...container.querySelectorAll('span')].find(
        (span) => span.textContent === 'Managed task',
      );
      expect(title).toBeDefined();
      await act(async () => {
        title!.dispatchEvent(
          new MouseEvent('click', { bubbles: true, detail: 1 }),
        );
      });
      expect(
        container.querySelector('[data-web-shell-pane-title-input]'),
      ).toBeNull();
    } finally {
      target.remove();
    }
  });
}
