// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../i18n';
import { TaskStopButton } from './TaskStopButton';
import styles from './tasks-core.module.css';

describe('TaskStopButton', () => {
  let root: Root;
  let container: HTMLDivElement;
  beforeEach(() => {
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
  });
  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
  });
  async function render(busy: boolean, onClick: () => void) {
    await act(async () =>
      root.render(
        <I18nProvider language="en">
          <TaskStopButton busy={busy} onClick={onClick} />
        </I18nProvider>,
      ),
    );
  }
  function button(): HTMLButtonElement {
    return container.querySelector('button')!;
  }

  it('shows the stop label and is enabled when idle', async () => {
    const onClick = vi.fn();
    await render(false, onClick);
    expect(button().type).toBe('button');
    expect(button().classList.contains(styles.stopButton)).toBe(true);
    expect(button().textContent).toBe('Stop');
    expect(button().disabled).toBe(false);
    await act(async () => button().click());
    expect(onClick).toHaveBeenCalledOnce();
  });

  it('shows the loading label and is disabled when busy', async () => {
    const onClick = vi.fn();
    await render(true, onClick);
    expect(button().textContent).toBe('Loading...');
    expect(button().disabled).toBe(true);
    await act(async () => button().click());
    expect(onClick).not.toHaveBeenCalled();
  });
});
