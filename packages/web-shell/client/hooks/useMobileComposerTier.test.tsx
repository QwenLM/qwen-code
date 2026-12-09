// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import {
  resolveSessionControlFocusSelector,
  restoreMovedSessionControlFocus,
} from '../components/toolbarDropdown';

describe('session control focus restoration helpers', () => {
  it('resolves selectors for all session controls and skips disabled targets on restore', () => {
    const root = document.createElement('div');
    root.innerHTML = `
      <button data-web-shell-mode-button></button>
      <button data-web-shell-model-button disabled></button>
      <button data-web-shell-plan-button aria-disabled="true"></button>
      <button data-web-shell-workflow-chip></button>
      <label data-web-shell-workflow-switch><button role="switch"></button></label>
      <label data-web-shell-plan-control><button role="switch"></button></label>
      <textarea></textarea>
    `;
    document.body.appendChild(root);
    try {
      const mode = root.querySelector('[data-web-shell-mode-button]')!;
      const model = root.querySelector('[data-web-shell-model-button]')!;
      const plan = root.querySelector('[data-web-shell-plan-button]')!;
      const workflowChip = root.querySelector(
        '[data-web-shell-workflow-chip]',
      )!;
      const workflowSwitch = root.querySelector(
        '[data-web-shell-workflow-switch] [role="switch"]',
      )!;
      const planSwitch = root.querySelector(
        '[data-web-shell-plan-control] [role="switch"]',
      )!;
      const textarea = root.querySelector('textarea')!;

      expect(resolveSessionControlFocusSelector(mode)).toBe(
        '[data-web-shell-mode-button]',
      );
      expect(resolveSessionControlFocusSelector(model)).toBe(
        '[data-web-shell-model-button]',
      );
      expect(resolveSessionControlFocusSelector(plan)).toBe(
        '[data-web-shell-plan-button]',
      );
      expect(resolveSessionControlFocusSelector(workflowChip)).toBe(
        '[data-web-shell-workflow-chip]',
      );
      expect(resolveSessionControlFocusSelector(workflowSwitch)).toBe(
        '[data-web-shell-workflow-switch] [role="switch"]',
      );
      expect(resolveSessionControlFocusSelector(planSwitch)).toBe(
        '[data-web-shell-plan-control] [role="switch"]',
      );
      expect(resolveSessionControlFocusSelector(textarea)).toBeNull();
      expect(resolveSessionControlFocusSelector(null)).toBeNull();

      restoreMovedSessionControlFocus(root, '[data-web-shell-mode-button]');
      expect(document.activeElement).toBe(mode);
      restoreMovedSessionControlFocus(
        root,
        '[data-web-shell-workflow-switch] [role="switch"]',
      );
      expect(document.activeElement).toBe(workflowSwitch);
      (document.activeElement as HTMLElement).blur();
      restoreMovedSessionControlFocus(root, '[data-web-shell-model-button]');
      expect(document.activeElement).toBe(document.body);
      restoreMovedSessionControlFocus(root, '[data-web-shell-plan-button]');
      expect(document.activeElement).toBe(document.body);
    } finally {
      root.remove();
    }
  });
});
