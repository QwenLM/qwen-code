// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from '@testing-library/react';
import { useLayoutEffect, useRef } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { I18nProvider } from '../../i18n';
import { GitHubPrSettings } from './GitHubPrSettings';

afterEach(cleanup);

const workspaces = [
  { id: 'ws', cwd: '/work' },
  { id: 'ws-b', cwd: '/work-b' },
];

function settings(overrides: Record<string, unknown> = {}) {
  return {
    enabled: false,
    revision: 'one',
    modelServiceId: '',
    models: ['test-flash(openai)'],
    repositories: {},
    maxConcurrentTasks: 1,
    ...overrides,
  };
}

function mount(
  client: { inboxPrSettings: ReturnType<typeof vi.fn> },
  options: {
    workspaces?: typeof workspaces;
    lockedCwd?: string;
    language?: 'en' | 'ja';
    revision?: number;
  } = {},
) {
  return (
    <I18nProvider language={options.language ?? 'en'}>
      <GitHubPrSettings
        client={client}
        revision={options.revision}
        lockedCwd={options.lockedCwd}
        workspaces={options.workspaces ?? workspaces}
      />
    </I18nProvider>
  );
}

it('submits only the selected public fields and displays the restart notice', async () => {
  const value = settings();
  const inboxPrSettings = vi
    .fn()
    .mockResolvedValueOnce(value)
    .mockResolvedValueOnce(
      settings({
        enabled: true,
        revision: 'two',
        modelServiceId: value.models[0],
        repositories: { 'github.com/team/repo': 'ws' },
      }),
    );
  render(mount({ inboxPrSettings }, { workspaces: [workspaces[0]!] }));
  fireEvent.click(await screen.findByText('Automated GitHub PR settings'));
  fireEvent.click(screen.getByRole('checkbox'));
  fireEvent.change(screen.getByRole('combobox'), {
    target: { value: value.models[0] },
  });
  fireEvent.click(screen.getByText('+ GitHub → Workspace'));
  fireEvent.change(screen.getByLabelText('GitHub repository'), {
    target: { value: 'github.com/Team/Repo' },
  });
  fireEvent.change(screen.getByLabelText('Workspace'), {
    target: { value: 'ws' },
  });
  fireEvent.click(screen.getByText('Save for next daemon start'));
  await screen.findByText('Saved. Restart the daemon to apply.');
  expect(inboxPrSettings).toHaveBeenLastCalledWith({
    enabled: true,
    revision: 'one',
    maxConcurrentTasks: 1,
    modelServiceId: value.models[0],
    repositories: { 'github.com/team/repo': 'ws' },
  });
  expect(
    (screen.getByLabelText('GitHub repository') as HTMLInputElement).value,
  ).toBe('github.com/team/repo');
  fireEvent.click(screen.getByText('+ GitHub → Workspace'));
  expect(screen.queryByText('Saved. Restart the daemon to apply.')).toBeNull();
});

it('ignores a late response from a superseded client', async () => {
  let finish!: (value: ReturnType<typeof settings>) => void;
  const clientA = {
    inboxPrSettings: vi.fn(
      () =>
        new Promise<ReturnType<typeof settings>>((resolve) => {
          finish = resolve;
        }),
    ),
  };
  const clientB = {
    inboxPrSettings: vi
      .fn()
      .mockResolvedValue(settings({ maxConcurrentTasks: 6 })),
  };
  const view = (client: typeof clientA) =>
    mount(client as unknown as { inboxPrSettings: ReturnType<typeof vi.fn> });
  const { rerender } = render(view(clientA));
  rerender(view(clientB));
  const input = (await screen.findByLabelText(
    /Maximum concurrent tasks/,
  )) as HTMLInputElement;
  expect(input.value).toBe('6');
  await act(async () => {
    finish(settings({ maxConcurrentTasks: 9 }));
  });
  const live = screen.getByLabelText(
    /Maximum concurrent tasks/,
  ) as HTMLInputElement;
  expect(live).toBe(input);
  expect(live.value).toBe('6');
  expect(screen.queryByDisplayValue('9')).toBeNull();
});

it('ignores a late rejection from a superseded client', async () => {
  let fail!: (error: Error) => void;
  const clientA = {
    inboxPrSettings: vi.fn(
      () =>
        new Promise<ReturnType<typeof settings>>((_resolve, reject) => {
          fail = reject;
        }),
    ),
  };
  const clientB = {
    inboxPrSettings: vi.fn().mockResolvedValue(settings()),
  };
  const view = (client: typeof clientA) =>
    mount(client as unknown as { inboxPrSettings: ReturnType<typeof vi.fn> });
  const { rerender } = render(view(clientA));
  rerender(view(clientB));
  await screen.findByLabelText(/Maximum concurrent tasks/);
  await act(async () => {
    fail(new Error('boom'));
  });
  expect(screen.getByLabelText(/Maximum concurrent tasks/)).toBeTruthy();
  expect(
    screen.queryByText('Could not load PR settings. Refresh to try again.'),
  ).toBeNull();
});

it('renders a status message when the initial settings load fails', async () => {
  render(
    mount({
      inboxPrSettings: vi.fn().mockRejectedValue(new Error('boom')),
    }),
  );
  expect((await screen.findByRole('status')).textContent).toBe(
    'Could not load PR settings. Refresh to try again.',
  );
});

it('renders nothing when the settings route returns 404', async () => {
  render(
    mount({
      inboxPrSettings: vi
        .fn()
        .mockRejectedValue(
          Object.assign(new Error('missing'), { status: 404 }),
        ),
    }),
  );
  await act(async () => {
    await Promise.resolve();
  });
  expect(screen.queryByRole('status')).toBeNull();
  expect(screen.queryByText('Automated GitHub PR settings')).toBeNull();
});

it('clears a load failure when switching to a working client', async () => {
  const clientA = {
    inboxPrSettings: vi.fn().mockRejectedValue(new Error('boom')),
  };
  const clientB = {
    inboxPrSettings: vi.fn().mockResolvedValue(settings()),
  };
  const view = (client: typeof clientA) =>
    mount(client as unknown as { inboxPrSettings: ReturnType<typeof vi.fn> });
  const { rerender } = render(view(clientA));
  await screen.findByRole('status');
  rerender(view(clientB));
  expect(await screen.findByLabelText(/Maximum concurrent tasks/)).toBeTruthy();
  expect(
    screen.queryByText('Could not load PR settings. Refresh to try again.'),
  ).toBeNull();
});

it('hides the loaded form before passive effects while a replacement client is pending', async () => {
  const clientA = {
    inboxPrSettings: vi.fn().mockResolvedValue(settings()),
  };
  let finishB!: (value: ReturnType<typeof settings>) => void;
  const clientB = {
    inboxPrSettings: vi.fn(
      () =>
        new Promise<ReturnType<typeof settings>>((resolve) => {
          finishB = resolve;
        }),
    ),
  };
  const seen: boolean[] = [];
  function Probe({ client }: { client: typeof clientA }) {
    const ref = useRef<HTMLDivElement>(null);
    useLayoutEffect(() => {
      seen.push(ref.current?.querySelector('form') !== null);
    });
    return (
      <div ref={ref}>
        {mount(
          client as unknown as {
            inboxPrSettings: ReturnType<typeof vi.fn>;
          },
        )}
      </div>
    );
  }
  const { rerender } = render(<Probe client={clientA} />);
  await screen.findByText('Automated GitHub PR settings');
  seen.length = 0;
  rerender(<Probe client={clientB} />);
  expect(seen).toEqual([false]);
  expect(screen.queryByText('Automated GitHub PR settings')).toBeNull();
  await act(async () => {
    finishB(settings({ maxConcurrentTasks: 6 }));
  });
  fireEvent.click(await screen.findByText('Automated GitHub PR settings'));
  expect(screen.getByDisplayValue('6')).toBeTruthy();
});

it('uses the shared checkbox primitive and settings-specific title', async () => {
  render(mount({ inboxPrSettings: vi.fn().mockResolvedValue(settings()) }));
  expect(
    (await screen.findByText('Automated GitHub PR settings')).textContent,
  ).toBe('Automated GitHub PR settings');
  expect(screen.queryByText('Automated GitHub PR tasks')).toBeNull();
  const checkbox = screen.getByRole('checkbox');
  expect(checkbox.tagName).toBe('BUTTON');
  expect(checkbox.getAttribute('data-slot')).toBe('checkbox');
});

it('mirrors daemon repository length caps', async () => {
  render(
    mount({
      inboxPrSettings: vi.fn().mockResolvedValue(
        settings({
          repositories: { 'github.com/team/a': 'ws' },
        }),
      ),
    }),
  );
  fireEvent.click(await screen.findByText('Automated GitHub PR settings'));
  const repo = screen.getByLabelText('GitHub repository');
  const save = screen
    .getByText('Save for next daemon start')
    .closest('button')!;
  fireEvent.change(repo, {
    target: { value: `github.com/${'a'.repeat(40)}/repo` },
  });
  expect(save.disabled).toBe(true);
  expect(
    screen.getByText('Repositories must look like github.com/owner/repo.'),
  ).toBeTruthy();
  fireEvent.change(repo, {
    target: {
      value: `github.com/${'a'.repeat(39)}/${'b'.repeat(100)}`,
    },
  });
  expect(save.disabled).toBe(false);
  fireEvent.change(repo, {
    target: {
      value: `github.com/${'a'.repeat(39)}/${'b'.repeat(101)}`,
    },
  });
  expect(save.disabled).toBe(true);
});

it('disables save when enabled without mappings or a selected model', async () => {
  render(mount({ inboxPrSettings: vi.fn().mockResolvedValue(settings()) }));
  fireEvent.click(await screen.findByText('Automated GitHub PR settings'));
  const save = screen
    .getByText('Save for next daemon start')
    .closest('button')!;
  fireEvent.click(screen.getByRole('checkbox'));
  expect(save.disabled).toBe(true);
  expect(screen.getByText('Add at least one repository mapping.')).toBeTruthy();
  expect(save.getAttribute('aria-describedby')).toBeTruthy();
  fireEvent.click(screen.getByText('+ GitHub → Workspace'));
  fireEvent.change(screen.getByLabelText('GitHub repository'), {
    target: { value: 'github.com/team/a' },
  });
  expect(save.disabled).toBe(true);
  expect(
    screen.getByText('Select an eligible workspace for every mapping.'),
  ).toBeTruthy();
  fireEvent.change(screen.getByLabelText('Workspace'), {
    target: { value: 'ws' },
  });
  expect(save.disabled).toBe(true);
  expect(
    screen.queryByText('Select an eligible workspace for every mapping.'),
  ).toBeNull();
  expect(screen.queryByText('Add at least one repository mapping.')).toBeNull();
  expect(screen.getByText('Select a review model.')).toBeTruthy();
  fireEvent.change(screen.getByLabelText('Flash model'), {
    target: { value: 'test-flash(openai)' },
  });
  expect(save.disabled).toBe(false);
  expect(screen.queryByText('Select a review model.')).toBeNull();
  expect(save.getAttribute('aria-describedby')).toBeNull();
});

it('explains an empty operator catalog and disables save', async () => {
  render(
    mount({
      inboxPrSettings: vi.fn().mockResolvedValue(settings({ models: [] })),
    }),
  );
  fireEvent.click(await screen.findByText('Automated GitHub PR settings'));
  expect(
    screen.getByText(
      'No review models are configured. Check the operator configuration.',
    ),
  ).toBeTruthy();
  expect(
    screen.getByText('Save for next daemon start').closest('button')!.disabled,
  ).toBe(true);
});

it('keeps save focusable and blocks double submit while saving', async () => {
  let finish!: (value: ReturnType<typeof settings>) => void;
  const value = settings({
    repositories: { 'github.com/team/a': 'ws' },
  });
  const inboxPrSettings = vi
    .fn()
    .mockResolvedValueOnce(value)
    .mockReturnValueOnce(
      new Promise<ReturnType<typeof settings>>((resolve) => {
        finish = resolve;
      }),
    );
  render(mount({ inboxPrSettings }));
  fireEvent.click(await screen.findByText('Automated GitHub PR settings'));
  const save = screen
    .getByText('Save for next daemon start')
    .closest('button') as HTMLButtonElement;
  save.focus();
  fireEvent.click(save);
  await waitFor(() => expect(inboxPrSettings).toHaveBeenCalledTimes(2));
  expect(save.disabled).toBe(false);
  expect(save.closest('fieldset')!.disabled).toBe(false);
  expect(save.closest('form')!.getAttribute('aria-busy')).toBe('true');
  const checkbox = screen.getByRole('checkbox') as HTMLButtonElement;
  const repo = screen.getByLabelText('GitHub repository') as HTMLInputElement;
  const remove = screen.getByRole('button', {
    name: 'Remove mapping 1 (github.com/team/a)',
  }) as HTMLButtonElement;
  const model = screen.getByLabelText('Flash model') as HTMLSelectElement;
  const limit = screen.getByLabelText(
    /Maximum concurrent tasks/,
  ) as HTMLInputElement;
  const workspace = screen.getByLabelText('Workspace') as HTMLSelectElement;
  const add = screen
    .getByText('+ GitHub → Workspace')
    .closest('button') as HTMLButtonElement;
  expect(checkbox.disabled).toBe(true);
  expect(repo.disabled).toBe(true);
  expect(remove.disabled).toBe(true);
  expect(model.disabled).toBe(true);
  expect(limit.disabled).toBe(true);
  expect(workspace.disabled).toBe(true);
  expect(add.disabled).toBe(true);
  fireEvent.click(save);
  expect(inboxPrSettings).toHaveBeenCalledTimes(2);
  await act(async () => {
    finish(value);
  });
  await waitFor(() =>
    expect(save.closest('form')!.getAttribute('aria-busy')).toBe('false'),
  );
  expect(document.activeElement).toBe(save);
  expect(checkbox.disabled).toBe(false);
  expect(
    (screen.getByLabelText('GitHub repository') as HTMLInputElement).disabled,
  ).toBe(false);
  expect(
    (
      screen.getByRole('button', {
        name: 'Remove mapping 1 (github.com/team/a)',
      }) as HTMLButtonElement
    ).disabled,
  ).toBe(false);
  expect(
    (screen.getByLabelText('Flash model') as HTMLSelectElement).disabled,
  ).toBe(false);
  expect(
    (screen.getByLabelText(/Maximum concurrent tasks/) as HTMLInputElement)
      .disabled,
  ).toBe(false);
  expect(
    (screen.getByLabelText('Workspace') as HTMLSelectElement).disabled,
  ).toBe(false);
  expect(
    screen.getByText('+ GitHub → Workspace').closest('button')!.disabled,
  ).toBe(false);
});

it('re-enables controls and allows retry after a failed save', async () => {
  const value = settings({
    repositories: { 'github.com/team/a': 'ws' },
  });
  const inboxPrSettings = vi
    .fn()
    .mockResolvedValueOnce(value)
    .mockRejectedValueOnce(new Error('409'))
    .mockResolvedValueOnce(value);
  render(mount({ inboxPrSettings }));
  fireEvent.click(await screen.findByText('Automated GitHub PR settings'));
  const form = screen.getByText('Save for next daemon start').closest('form')!;
  const save = screen
    .getByText('Save for next daemon start')
    .closest('button') as HTMLButtonElement;
  fireEvent.click(save);
  await screen.findByText(
    'Could not save. Refresh and check the operator configuration.',
  );
  expect(form.getAttribute('aria-busy')).toBe('false');
  expect(save.disabled).toBe(false);
  expect((screen.getByRole('checkbox') as HTMLButtonElement).disabled).toBe(
    false,
  );
  expect(
    (screen.getByLabelText('GitHub repository') as HTMLInputElement).disabled,
  ).toBe(false);
  fireEvent.click(save);
  await waitFor(() => expect(inboxPrSettings).toHaveBeenCalledTimes(3));
  expect(
    await screen.findByText('Saved. Restart the daemon to apply.'),
  ).toBeTruthy();
});

it('validates maxConcurrentTasks range and keeps typed zero visible', async () => {
  render(
    mount({
      inboxPrSettings: vi.fn().mockResolvedValue(
        settings({
          modelServiceId: 'test-flash(openai)',
          repositories: { 'github.com/team/a': 'ws' },
        }),
      ),
    }),
  );
  fireEvent.click(await screen.findByText('Automated GitHub PR settings'));
  const limit = screen.getByLabelText(
    /Maximum concurrent tasks/,
  ) as HTMLInputElement;
  const save = screen
    .getByText('Save for next daemon start')
    .closest('button')!;
  fireEvent.change(limit, { target: { value: '0' } });
  expect(limit.value).toBe('0');
  expect(save.disabled).toBe(true);
  expect(
    screen.getByText('Maximum concurrent tasks must be between 1 and 16.'),
  ).toBeTruthy();
  fireEvent.change(limit, { target: { value: '' } });
  expect(limit.value).toBe('');
  expect(save.disabled).toBe(true);
  fireEvent.change(limit, { target: { value: '17' } });
  expect(save.disabled).toBe(true);
  fireEvent.change(limit, { target: { value: '16' } });
  expect(save.disabled).toBe(false);
});

it('groups mapping rows with row-scoped accessible names', async () => {
  render(
    mount({
      inboxPrSettings: vi.fn().mockResolvedValue(
        settings({
          repositories: {
            'github.com/team/a': 'ws',
            'github.com/team/b': 'ws-b',
          },
        }),
      ),
    }),
  );
  fireEvent.click(await screen.findByText('Automated GitHub PR settings'));
  const second = screen.getByRole('group', { name: 'Mapping 2' });
  expect(
    (within(second).getByLabelText('GitHub repository') as HTMLInputElement)
      .value,
  ).toBe('github.com/team/b');
  expect(
    (within(second).getByLabelText('Workspace') as HTMLSelectElement).value,
  ).toBe('ws-b');
  expect(
    within(second).getByRole('button', {
      name: 'Remove mapping 2 (github.com/team/b)',
    }),
  ).toBeTruthy();
  fireEvent.click(screen.getByText('+ GitHub → Workspace'));
  const third = screen.getByRole('group', { name: 'Mapping 3' });
  const remove = within(third).getByRole('button', {
    name: 'Remove mapping 3',
  });
  expect(remove.textContent).toBe('−');
});

it('keeps stable row identity and moves focus after removal and addition', async () => {
  render(
    mount({
      inboxPrSettings: vi.fn().mockResolvedValue(
        settings({
          repositories: {
            'github.com/team/a': 'ws',
            'github.com/team/b': 'ws-b',
          },
        }),
      ),
    }),
  );
  fireEvent.click(await screen.findByText('Automated GitHub PR settings'));
  fireEvent.click(
    screen.getByRole('button', {
      name: 'Remove mapping 1 (github.com/team/a)',
    }),
  );
  const remaining = screen.getByRole('group', { name: 'Mapping 1' });
  expect(
    (within(remaining).getByLabelText('GitHub repository') as HTMLInputElement)
      .value,
  ).toBe('github.com/team/b');
  expect(
    (within(remaining).getByLabelText('Workspace') as HTMLSelectElement).value,
  ).toBe('ws-b');
  const remainingRemove = within(remaining).getByRole('button', {
    name: 'Remove mapping 1 (github.com/team/b)',
  });
  expect(document.activeElement).toBe(remainingRemove);
  fireEvent.click(remainingRemove);
  expect(document.activeElement).toBe(
    screen.getByText('+ GitHub → Workspace').closest('button'),
  );
  fireEvent.click(screen.getByText('+ GitHub → Workspace'));
  expect(document.activeElement).toBe(
    screen.getByLabelText('GitHub repository'),
  );
});

it('keeps focus when removing a row that uncovers a preserved collision', async () => {
  render(
    mount(
      {
        inboxPrSettings: vi.fn().mockResolvedValue(
          settings({
            repositories: {
              'github.com/team/a': 'ws',
              'github.com/team/b': 'ws-b',
            },
          }),
        ),
      },
      { lockedCwd: '/work' },
    ),
  );
  fireEvent.click(await screen.findByText('Automated GitHub PR settings'));
  fireEvent.change(screen.getByLabelText('GitHub repository'), {
    target: { value: 'github.com/team/b' },
  });
  expect(screen.getByRole('group', { name: 'Mapping 2' })).toBeTruthy();
  const remove = screen.getByRole('button', {
    name: 'Remove mapping 1 (github.com/team/b)',
  });
  remove.focus();
  fireEvent.click(remove);
  expect(document.activeElement).toBe(
    screen.getByText('+ GitHub → Workspace').closest('button'),
  );
});

it('falls back to the form when removal disables the add button', async () => {
  render(
    mount(
      {
        inboxPrSettings: vi.fn().mockResolvedValue(
          settings({
            repositories: { 'github.com/team/a': 'ws' },
          }),
        ),
      },
      { workspaces: [], lockedCwd: '/work' },
    ),
  );
  fireEvent.click(await screen.findByText('Automated GitHub PR settings'));
  const remove = screen.getByRole('button', {
    name: 'Remove mapping 1 (github.com/team/a)',
  });
  const form = remove.closest('form')!;
  remove.focus();
  fireEvent.click(remove);
  expect(document.activeElement).toBe(form);
});

it('re-submits hidden preserved mappings on a locked save', async () => {
  const inboxPrSettings = vi.fn().mockResolvedValue(
    settings({
      repositories: {
        'github.com/team/a': 'ws',
        'github.com/team/b': 'ws-b',
      },
    }),
  );
  render(mount({ inboxPrSettings }, { lockedCwd: '/work' }));
  fireEvent.click(await screen.findByText('Automated GitHub PR settings'));
  fireEvent.click(screen.getByText('Save for next daemon start'));
  await waitFor(() => expect(inboxPrSettings).toHaveBeenCalledTimes(2));
  expect(inboxPrSettings).toHaveBeenLastCalledWith(
    expect.objectContaining({
      repositories: {
        'github.com/team/a': 'ws',
        'github.com/team/b': 'ws-b',
      },
    }),
  );
});

it('keeps row focus when a save response reconciles a case-normalized repo', async () => {
  const value = settings({
    modelServiceId: 'test-flash(openai)',
    repositories: { 'github.com/team/a': 'ws' },
  });
  const inboxPrSettings = vi
    .fn()
    .mockResolvedValueOnce(value)
    .mockResolvedValueOnce(
      settings({
        revision: 'two',
        modelServiceId: 'test-flash(openai)',
        repositories: { 'github.com/team/a': 'ws' },
      }),
    );
  render(mount({ inboxPrSettings }));
  fireEvent.click(await screen.findByText('Automated GitHub PR settings'));
  const repo = screen.getByLabelText('GitHub repository') as HTMLInputElement;
  fireEvent.change(repo, { target: { value: 'github.com/Team/A' } });
  repo.focus();
  fireEvent.submit(repo.closest('form')!);
  await screen.findByText('Saved. Restart the daemon to apply.');
  const liveRepo = screen.getByLabelText(
    'GitHub repository',
  ) as HTMLInputElement;
  expect(liveRepo).toBe(repo);
  expect(liveRepo.value).toBe('github.com/team/a');
  expect(document.activeElement).toBe(liveRepo);
});

it('restores focus after a slow save explicitly blurs the focused field', async () => {
  const value = settings({
    modelServiceId: 'test-flash(openai)',
    repositories: { 'github.com/team/a': 'ws' },
  });
  let finish!: (value: ReturnType<typeof settings>) => void;
  const inboxPrSettings = vi
    .fn()
    .mockResolvedValueOnce(value)
    .mockReturnValueOnce(
      new Promise<ReturnType<typeof settings>>((resolve) => {
        finish = resolve;
      }),
    );
  render(mount({ inboxPrSettings }));
  fireEvent.click(await screen.findByText('Automated GitHub PR settings'));
  const repo = screen.getByLabelText('GitHub repository') as HTMLInputElement;
  repo.focus();
  fireEvent.submit(repo.closest('form')!);
  expect(repo.closest('form')!.getAttribute('aria-busy')).toBe('true');
  const summary = screen.getByText('Automated GitHub PR settings');
  (summary.closest('summary') as HTMLElement).focus();
  expect(document.activeElement).not.toBe(repo);
  await act(async () => {
    finish(
      settings({
        revision: 'two',
        modelServiceId: 'test-flash(openai)',
        repositories: { 'github.com/team/a': 'ws' },
      }),
    );
  });
  await waitFor(() => expect(repo.isConnected).toBe(true));
  expect(document.activeElement).toBe(repo);
});

it('rebases the draft revision on refresh after a dirty 409 save', async () => {
  const value = settings({
    modelServiceId: 'test-flash(openai)',
    repositories: { 'github.com/team/a': 'ws' },
  });
  const latest = { ...value, revision: 'two' };
  const inboxPrSettings = vi
    .fn()
    .mockResolvedValueOnce(value)
    .mockRejectedValueOnce(new Error('409'))
    .mockResolvedValueOnce(latest)
    .mockResolvedValueOnce(latest);
  const client = { inboxPrSettings };
  const view = (revision: number) => mount(client, { revision });
  const { rerender } = render(view(0));
  fireEvent.click(await screen.findByText('Automated GitHub PR settings'));
  fireEvent.change(screen.getByLabelText(/Maximum concurrent tasks/), {
    target: { value: '5' },
  });
  const save = () =>
    screen.getByText('Save for next daemon start').closest('button')!;
  fireEvent.click(save());
  await screen.findByText(
    'Could not save. Refresh and check the operator configuration.',
  );
  await waitFor(() => expect(inboxPrSettings).toHaveBeenCalledTimes(2));
  rerender(view(1));
  await waitFor(() => expect(inboxPrSettings).toHaveBeenCalledTimes(3));
  await waitFor(() =>
    expect(
      screen.queryByText(
        'Could not save. Refresh and check the operator configuration.',
      ),
    ).toBeNull(),
  );
  fireEvent.click(save());
  await screen.findByText('Saved. Restart the daemon to apply.');
  expect(inboxPrSettings).toHaveBeenLastCalledWith(
    expect.objectContaining({ revision: 'two', maxConcurrentTasks: 5 }),
  );
});

it('merges new server mappings into a dirty draft on refresh', async () => {
  const value = settings({
    modelServiceId: 'test-flash(openai)',
    repositories: { 'github.com/team/a': 'ws' },
  });
  const latest = {
    ...value,
    revision: 'two',
    repositories: {
      'github.com/team/a': 'ws',
      'github.com/team/b': 'ws-b',
    },
  };
  const inboxPrSettings = vi
    .fn()
    .mockResolvedValueOnce(value)
    .mockResolvedValueOnce(latest)
    .mockResolvedValueOnce(latest);
  const client = { inboxPrSettings };
  const view = (revision: number) => mount(client, { revision });
  const { rerender } = render(view(0));
  fireEvent.click(await screen.findByText('Automated GitHub PR settings'));
  fireEvent.change(screen.getByLabelText(/Maximum concurrent tasks/), {
    target: { value: '5' },
  });
  rerender(view(1));
  await waitFor(() => expect(inboxPrSettings).toHaveBeenCalledTimes(2));
  expect(await screen.findByDisplayValue('github.com/team/b')).toBeTruthy();
  expect(screen.getByDisplayValue('5')).toBeTruthy();
  fireEvent.click(
    screen.getByText('Save for next daemon start').closest('button')!,
  );
  await screen.findByText('Saved. Restart the daemon to apply.');
  expect(inboxPrSettings).toHaveBeenLastCalledWith(
    expect.objectContaining({
      revision: 'two',
      maxConcurrentTasks: 5,
      repositories: {
        'github.com/team/a': 'ws',
        'github.com/team/b': 'ws-b',
      },
    }),
  );
});

it('clears the saved notice when the checkbox, model, or limit changes', async () => {
  const value = settings({
    modelServiceId: 'test-flash(openai)',
    repositories: { 'github.com/team/a': 'ws' },
  });
  const inboxPrSettings = vi.fn().mockResolvedValue(value);
  render(mount({ inboxPrSettings }));
  fireEvent.click(await screen.findByText('Automated GitHub PR settings'));
  const save = () =>
    screen.getByText('Save for next daemon start').closest('button')!;
  fireEvent.click(save());
  await screen.findByText('Saved. Restart the daemon to apply.');
  fireEvent.click(screen.getByRole('checkbox'));
  expect(screen.queryByText('Saved. Restart the daemon to apply.')).toBeNull();
  fireEvent.click(save());
  await screen.findByText('Saved. Restart the daemon to apply.');
  fireEvent.change(screen.getByLabelText('Flash model'), {
    target: { value: '' },
  });
  expect(screen.queryByText('Saved. Restart the daemon to apply.')).toBeNull();
  fireEvent.click(save());
  await screen.findByText('Saved. Restart the daemon to apply.');
  fireEvent.change(screen.getByLabelText(/Maximum concurrent tasks/), {
    target: { value: '2' },
  });
  expect(screen.queryByText('Saved. Restart the daemon to apply.')).toBeNull();
});

it('shows unavailable stored workspaces and disables add and save', async () => {
  render(
    mount(
      {
        inboxPrSettings: vi.fn().mockResolvedValue(
          settings({
            repositories: { 'github.com/team/a': 'ws' },
          }),
        ),
      },
      { workspaces: [] },
    ),
  );
  fireEvent.click(await screen.findByText('Automated GitHub PR settings'));
  const select = screen.getByLabelText('Workspace') as HTMLSelectElement;
  expect(select.value).toBe('ws');
  expect(
    screen
      .getByRole('option', { name: 'ws — Unavailable' })
      .hasAttribute('disabled'),
  ).toBe(true);
  expect(
    screen.getByText('+ GitHub → Workspace').closest('button')!.disabled,
  ).toBe(true);
  expect(
    screen.getByText('No eligible workspaces are available to map.'),
  ).toBeTruthy();
  expect(
    screen.getByText('Save for next daemon start').closest('button')!.disabled,
  ).toBe(true);
});

it('renders blocked preserved mappings with removal and clears saved status', async () => {
  const inboxPrSettings = vi.fn().mockResolvedValue(
    settings({
      repositories: {
        'github.com/team/a': 'ws',
        'github.com/team/c': 'gone-ws',
      },
    }),
  );
  render(mount({ inboxPrSettings }, { lockedCwd: '/work' }));
  fireEvent.click(await screen.findByText('Automated GitHub PR settings'));
  const blocked = screen.getByRole('group', { name: 'Mapping 2' });
  expect(blocked.textContent).toContain('github.com/team/c');
  expect(blocked.textContent).toContain('Unavailable');
  expect(
    screen.getByText(
      'This mapping points to an unavailable workspace. Remove it to save.',
    ),
  ).toBeTruthy();
  const save = screen
    .getByText('Save for next daemon start')
    .closest('button')!;
  expect(save.disabled).toBe(true);
  fireEvent.click(
    screen.getByRole('button', {
      name: 'Remove mapping 2 (github.com/team/c)',
    }),
  );
  expect(save.disabled).toBe(false);
  fireEvent.click(save);
  await screen.findByText('Saved. Restart the daemon to apply.');
  fireEvent.click(
    screen.getByRole('button', {
      name: 'Remove mapping 1 (github.com/team/a)',
    }),
  );
  expect(screen.queryByText('Saved. Restart the daemon to apply.')).toBeNull();
});

it('surfaces colliding preserved mappings for removal', async () => {
  render(
    mount(
      {
        inboxPrSettings: vi.fn().mockResolvedValue(
          settings({
            repositories: {
              'github.com/team/a': 'ws',
              'github.com/team/B': 'ws-b',
              'github.com/team/b': 'ws-b',
            },
          }),
        ),
      },
      { lockedCwd: '/work' },
    ),
  );
  fireEvent.click(await screen.findByText('Automated GitHub PR settings'));
  const second = screen.getByRole('group', { name: 'Mapping 2' });
  expect(second.textContent).toContain('github.com/team/B');
  expect(screen.getByText('Repositories must be unique.')).toBeTruthy();
  const save = screen
    .getByText('Save for next daemon start')
    .closest('button')!;
  expect(save.disabled).toBe(true);
  fireEvent.click(
    screen.getByRole('button', {
      name: 'Remove mapping 2 (github.com/team/B)',
    }),
  );
  expect(save.disabled).toBe(false);
  expect(screen.queryByText('Repositories must be unique.')).toBeNull();
});

it('surfaces malformed preserved mappings for removal', async () => {
  render(
    mount(
      {
        inboxPrSettings: vi.fn().mockResolvedValue(
          settings({
            repositories: {
              'github.com/team/a': 'ws',
              'github.com/team': 'ws-b',
            },
          }),
        ),
      },
      { lockedCwd: '/work' },
    ),
  );
  fireEvent.click(await screen.findByText('Automated GitHub PR settings'));
  const malformed = screen.getByRole('group', { name: 'Mapping 2' });
  expect(malformed.textContent).toContain('github.com/team — ws-b');
  expect(
    screen.getByText('Repositories must look like github.com/owner/repo.'),
  ).toBeTruthy();
  const save = screen
    .getByText('Save for next daemon start')
    .closest('button')!;
  expect(save.disabled).toBe(true);
  fireEvent.click(
    screen.getByRole('button', {
      name: 'Remove mapping 2 (github.com/team)',
    }),
  );
  expect(save.disabled).toBe(false);
});

it('localizes empty catalog copy, labels, and summary in Japanese', async () => {
  render(
    mount(
      {
        inboxPrSettings: vi.fn().mockResolvedValue(
          settings({
            models: [],
            repositories: { 'github.com/team/a': 'ws' },
          }),
        ),
      },
      { language: 'ja' },
    ),
  );
  fireEvent.click(await screen.findByText('GitHub PR 自動レビュー設定'));
  expect(
    screen.getByText(
      'レビュー用モデルが設定されていません。管理者設定を確認してください。',
    ),
  ).toBeTruthy();
  expect(screen.getByLabelText('GitHub リポジトリ')).toBeTruthy();
  expect(screen.getByLabelText('Flash モデル')).toBeTruthy();
  expect(screen.queryByLabelText('GitHub')).toBeNull();
  expect(screen.getByText('+ GitHub → ワークスペース')).toBeTruthy();
  expect(screen.queryByText('+ GitHub → Workspace')).toBeNull();
  expect(screen.queryByText(/github-pr-operator\.json/)).toBeNull();
  expect(screen.queryByText(/\/review/)).toBeNull();
});
