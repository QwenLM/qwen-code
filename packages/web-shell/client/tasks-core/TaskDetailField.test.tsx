// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { TaskDetailField } from './TaskDetailField';
import styles from './tasks-core.module.css';

describe('TaskDetailField', () => {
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
  async function render(label: string, value: string, machine?: boolean) {
    await act(async () =>
      root.render(
        <TaskDetailField label={label} value={value} machine={machine} />,
      ),
    );
  }

  it('renders the label and caller-formatted value with accessible group linkage', async () => {
    await render('Created', '1/1/2026, 12:00:00 AM');
    const group = container.querySelector('[role="group"]')!;
    expect(group.classList.contains(styles.detailField)).toBe(true);
    const labelId = group.getAttribute('aria-labelledby');
    expect(labelId).toBeTruthy();
    const labelEl = document.getElementById(labelId!);
    expect(labelEl?.textContent).toBe('Created');
    expect(labelEl?.classList.contains(styles.detailFieldLabel)).toBe(true);
    const contentEl = group.children[1]!;
    expect(contentEl.textContent).toBe('1/1/2026, 12:00:00 AM');
    expect(contentEl.classList.contains(styles.detailContent)).toBe(true);
    expect(container.querySelector('[dir="ltr"]')).toBeNull();
  });

  it('forces LTR for machine values', async () => {
    await render('Working directory', '/work/project', true);
    expect(container.querySelector('[dir="ltr"]')?.textContent).toBe(
      '/work/project',
    );
  });
});
