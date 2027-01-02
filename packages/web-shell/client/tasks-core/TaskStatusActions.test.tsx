// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { TaskStatusActions } from './TaskStatusActions';
import styles from './tasks-core.module.css';

describe('TaskStatusActions', () => {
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

  it('wraps its children with the shared status-actions cluster class', async () => {
    await act(async () =>
      root.render(
        <TaskStatusActions>
          <span data-testid="badge-child">Running</span>
          <button type="button">Stop</button>
        </TaskStatusActions>,
      ),
    );
    const cluster = container.firstElementChild!;
    expect(cluster.classList.contains(styles.statusActions)).toBe(true);
    expect(
      cluster.querySelector('[data-testid="badge-child"]')?.textContent,
    ).toBe('Running');
    expect(cluster.querySelector('button')?.textContent).toBe('Stop');
  });
});
