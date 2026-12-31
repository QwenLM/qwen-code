// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { TaskStatusBadge } from './TaskStatusBadge';
import styles from './tasks-core.module.css';

describe('TaskStatusBadge', () => {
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
  async function render(status: string, label: string) {
    await act(async () =>
      root.render(<TaskStatusBadge status={status} label={label} />),
    );
  }

  it('renders the caller label on an outline badge with the shared class', async () => {
    await render('running', 'Running');
    const badge = container.querySelector('[data-slot="badge"]')!;
    expect(badge.textContent).toBe('Running');
    expect(badge.getAttribute('data-variant')).toBe('outline');
    expect(badge.classList.contains(styles.statusBadge)).toBe(true);
  });

  it('writes the normalized status into data-status', async () => {
    await render('in_progress', 'Running');
    expect(container.querySelector('[data-status="running"]')).not.toBeNull();
    await render('success', 'Completed');
    expect(container.querySelector('[data-status="completed"]')).not.toBeNull();
    await render('canceled', 'Cancelled');
    expect(container.querySelector('[data-status="cancelled"]')).not.toBeNull();
    await render('error', 'Failed');
    expect(container.querySelector('[data-status="failed"]')).not.toBeNull();
  });

  it('passes Managed-only statuses through to data-status', async () => {
    await render('recovery_blocked', 'Recovery blocked');
    expect(
      container.querySelector('[data-status="recovery_blocked"]'),
    ).not.toBeNull();
  });
});
