// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type {
  DaemonRewindSnapshotInfo,
  DaemonTranscriptBlock,
} from '@qwen-code/sdk/daemon';
import { I18nProvider } from '../../i18n';
import { RewindDialog } from './RewindDialog';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

if (!Element.prototype.scrollIntoView) {
  Element.prototype.scrollIntoView = () => {};
}

const blocks = [
  { id: 'user-A', kind: 'user', text: 'first turn', promptId: 'daemon-A' },
  { id: 'user-B', kind: 'user', text: 'second turn', promptId: 'daemon-B' },
] as unknown as DaemonTranscriptBlock[];

const snapshots: DaemonRewindSnapshotInfo[] = [
  {
    promptId: 'p0',
    daemonPromptId: 'daemon-A',
    turnIndex: 0,
    timestamp: '2026-01-01T00:00:00.000Z',
  },
  {
    promptId: 'p1',
    daemonPromptId: 'daemon-B',
    turnIndex: 1,
    timestamp: '2026-01-01T00:01:00.000Z',
  },
] as unknown as DaemonRewindSnapshotInfo[];

let container: HTMLDivElement | null = null;
let root: Root | null = null;
let mountedProps: Parameters<typeof RewindDialog>[0] | null = null;

function renderDialog(props: Parameters<typeof RewindDialog>[0]) {
  mountedProps = props;
  root!.render(
    <I18nProvider language="en">
      <RewindDialog {...props} />
    </I18nProvider>,
  );
}

async function mount(
  rewind: (id: string, options: { rewindFiles: boolean }) => Promise<void>,
  entries = snapshots,
  transcriptBlocks = blocks,
  initialDaemonPromptId?: string,
) {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    renderDialog({
      blocks: transcriptBlocks,
      initialDaemonPromptId,
      loadSnapshots: () => Promise.resolve({ snapshots: entries }),
      rewind,
      onError: vi.fn(),
      onClose: vi.fn(),
    });
  });
  // Flush the async loadSnapshots() effect.
  await act(async () => {});
}

function press(key: string) {
  act(() => {
    window.dispatchEvent(
      new KeyboardEvent('keydown', { key, cancelable: true }),
    );
  });
}

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  root = null;
  container = null;
});

describe('RewindDialog keyboard', () => {
  function rewindButton(): HTMLButtonElement {
    return Array.from(container!.querySelectorAll('button')).find((el) =>
      /rewind/i.test(el.textContent || ''),
    ) as HTMLButtonElement;
  }

  it('does not confirm a target until Enter — the button stays disabled', async () => {
    const rewind = vi.fn().mockResolvedValue(undefined);
    await mount(rewind);

    // Moving the cursor with arrows must not confirm anything yet.
    press('ArrowDown');
    press('ArrowUp');
    expect(rewind).not.toHaveBeenCalled();
    expect(rewindButton().disabled).toBe(true);

    // Enter commits the cursor row; it still does not run the rewind itself.
    press('Enter');
    expect(rewind).not.toHaveBeenCalled();
    expect(rewindButton().disabled).toBe(false);
  });

  it('the button rewinds the snapshot confirmed via keyboard', async () => {
    const rewind = vi.fn().mockResolvedValue(undefined);
    await mount(rewind);
    expect(container!.textContent).toContain('#2 second turn');

    // Move cursor to the 2nd snapshot and confirm it with Enter.
    press('ArrowDown');
    press('Enter');
    act(() => {
      rewindButton().dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(rewind).toHaveBeenCalledWith('p1', { rewindFiles: false });
  });

  it('does not relabel a retained checkpoint as an earlier visible turn', async () => {
    const rewind = vi.fn().mockResolvedValue(undefined);
    await mount(rewind, [snapshots[1]!]);
    expect(container!.textContent).toContain('#2 second turn');
    expect(container!.textContent).not.toContain('first turn');
    press('Enter');
    await act(async () => {
      rewindButton().click();
    });
    expect(rewind).toHaveBeenCalledWith('p1', { rewindFiles: false });
  });

  it('keeps session turn numbers after earlier transcript blocks are evicted', async () => {
    const rewind = vi.fn().mockResolvedValue(undefined);
    await mount(rewind, [{ ...snapshots[1]!, turnIndex: 40 }], [blocks[1]!]);
    expect(container!.querySelector('[role="option"]')?.textContent).toContain(
      '#41 second turn',
    );
    press('Enter');
    await act(async () => {
      rewindButton().click();
    });
    expect(rewind).toHaveBeenCalledWith('p1', { rewindFiles: false });
  });

  it('numbers the checkpoint the way the chat numbers it past an injected row', async () => {
    // The injected row shares the daemon prompt identity; the preview must
    // still come from the ordinary user block.
    const withInjected = [
      blocks[0]!,
      {
        id: 'injected',
        kind: 'user',
        text: 'injected mid turn',
        promptId: 'daemon-B',
        meta: { source: 'mid_turn_message_injected' },
      },
      blocks[1]!,
    ] as unknown as DaemonTranscriptBlock[];
    const rewind = vi.fn().mockResolvedValue(undefined);
    await mount(rewind, [snapshots[1]!], withInjected);
    expect(container!.textContent).toContain('#2 second turn');
    expect(container!.textContent).not.toContain('#3');
  });

  it.each(['missing', 'duplicate'])(
    'refuses a %s association instead of guessing an ordinal',
    async (kind) => {
      const entry = {
        ...snapshots[0]!,
        daemonPromptId: kind === 'missing' ? undefined : 'daemon-A',
      };
      const rewind = vi.fn().mockResolvedValue(undefined);
      await mount(
        rewind,
        kind === 'duplicate'
          ? [entry, { ...entry, promptId: 'duplicate' }]
          : [entry],
      );
      press('Enter');
      expect(rewindButton().disabled).toBe(true);
      expect(rewind).not.toHaveBeenCalled();
      if (kind === 'missing') {
        expect(container!.textContent).toContain('no prompt identity');
      }
    },
  );

  it('keeps a turn outside the loaded window rewindable by its identity', async () => {
    // The loaded transcript is a window, not the session: a truncated replay
    // leaves snapshots whose blocks were never paged in. The rewind itself
    // carries only the prompt identity, so those rows stay targetable and keep
    // their snapshot number even without preview text.
    const entry = { ...snapshots[0]!, daemonPromptId: 'not-paged-in' };
    const rewind = vi.fn().mockResolvedValue(undefined);
    await mount(rewind, [entry]);
    // The snapshot still supplies its number; only the preview falls back to
    // the identity-derived label.
    expect(container!.textContent).toContain('Prompt');
    expect(container!.textContent).toContain('#1');
    press('Enter');
    expect(rewindButton().disabled).toBe(false);
    await act(async () => {
      rewindButton().click();
    });
    expect(rewind).toHaveBeenCalledWith(entry.promptId, { rewindFiles: false });
  });

  it('preselects the turn of the given prompt identity but still waits for the button', async () => {
    const rewind = vi.fn().mockResolvedValue(undefined);
    await mount(rewind, snapshots, blocks, 'daemon-B');

    expect(
      container!
        .querySelector('[role="listbox"]')!
        .getAttribute('aria-activedescendant'),
    ).toBe('rewind-snapshot-list-opt-1');
    expect(rewindButton().disabled).toBe(false);
    expect(rewind).not.toHaveBeenCalled();

    await act(async () => {
      rewindButton().click();
    });
    expect(rewind).toHaveBeenCalledWith('p1', { rewindFiles: false });
  });

  it('selects nothing and says so when the given identity has no snapshot', async () => {
    const rewind = vi.fn().mockResolvedValue(undefined);
    await mount(rewind, snapshots, blocks, 'daemon-unknown');

    expect(container!.textContent).toContain('has no rewind point');
    expect(rewindButton().disabled).toBe(true);
    expect(rewind).not.toHaveBeenCalled();
  });

  it('opens without a target, as from /rewind, with no notice and no selection', async () => {
    const rewind = vi.fn().mockResolvedValue(undefined);
    await mount(rewind);

    expect(container!.textContent).not.toContain('has no rewind point');
    expect(rewindButton().disabled).toBe(true);
    expect(rewind).not.toHaveBeenCalled();
  });

  it('clears the no-rewind-point message once a turn is picked', async () => {
    await mount(vi.fn(), snapshots, blocks, 'daemon-unknown');
    expect(container!.textContent).toContain('has no rewind point');

    press('Enter');
    expect(rewindButton().disabled).toBe(false);
    expect(container!.textContent).not.toContain('has no rewind point');
  });

  it('does not preselect a duplicated identity and explains why', async () => {
    const entry = { ...snapshots[0]! };
    const rewind = vi.fn().mockResolvedValue(undefined);
    await mount(
      rewind,
      [entry, { ...entry, promptId: 'duplicate' }],
      blocks,
      'daemon-A',
    );
    expect(container!.textContent).toContain('has no rewind point');
    expect(rewindButton().disabled).toBe(true);
    expect(rewind).not.toHaveBeenCalled();
  });

  it('keeps a turn picked after the preselection when the transcript updates', async () => {
    const rewind = vi.fn().mockResolvedValue(undefined);
    await mount(rewind, snapshots, blocks, 'daemon-B');
    press('ArrowUp');
    press('Enter');
    await act(async () => {
      renderDialog({ ...mountedProps!, blocks: [...blocks] });
    });
    await act(async () => {
      rewindButton().click();
    });
    expect(rewind).toHaveBeenCalledWith('p0', { rewindFiles: false });
  });

  it('keeps a rewind failure visible when the row is picked again', async () => {
    const rewind = vi.fn().mockRejectedValue(new Error('boom'));
    await mount(rewind, snapshots, blocks, 'daemon-B');
    await act(async () => {
      rewindButton().click();
    });
    expect(container!.textContent).toContain('boom');
    press('Enter');
    expect(container!.textContent).toContain('boom');
  });

  it('disables keyboard navigation while a rewind is in flight', async () => {
    // A rewind that never settles keeps isRewinding true.
    const rewind = vi.fn().mockReturnValue(new Promise<void>(() => {}));
    await mount(rewind);

    const activeDescendant = () =>
      container!
        .querySelector('[role="listbox"]')!
        .getAttribute('aria-activedescendant');

    press('ArrowDown');
    press('Enter');
    expect(activeDescendant()).toBe('rewind-snapshot-list-opt-1');
    act(() => {
      rewindButton().dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(rewind).toHaveBeenCalledWith('p1', { rewindFiles: false });

    // While rewinding, arrows must not move the highlight (enabled: false).
    press('ArrowUp');
    expect(activeDescendant()).toBe('rewind-snapshot-list-opt-1');
  });

  it('shows an inline error and re-enables the button when rewind fails', async () => {
    const rewind = vi.fn().mockRejectedValue(new Error('boom'));
    await mount(rewind);

    press('ArrowDown');
    press('Enter');
    await act(async () => {
      rewindButton().dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });

    // The failure is visible in-dialog (toasts may be deduplicated upstream)
    // and the user can retry.
    expect(container!.textContent).toContain('boom');
    expect(rewindButton().disabled).toBe(false);
  });

  it('pulls focus into the listbox once snapshots arrive, if parked on the panel', async () => {
    // Simulate DialogShell's fallback: nothing focusable during loading, so
    // focus sits on the dialog panel.
    const panel = document.createElement('div');
    panel.setAttribute('role', 'dialog');
    panel.tabIndex = -1;
    document.body.appendChild(panel);
    panel.focus();
    expect(document.activeElement).toBe(panel);

    await mount(vi.fn().mockResolvedValue(undefined));

    const listbox = container!.querySelector<HTMLElement>('[role="listbox"]');
    expect(document.activeElement).toBe(listbox);
    panel.remove();
  });
});

describe('RewindDialog file revert', () => {
  const withDiffStats = [
    {
      ...snapshots[0]!,
      diffStats: { filesChanged: 0, insertions: 0, deletions: 0 },
    },
    {
      ...snapshots[1]!,
      diffStats: { filesChanged: 2, insertions: 5, deletions: 1 },
    },
  ] as DaemonRewindSnapshotInfo[];

  function revertFilesBox(): HTMLInputElement {
    return container!.querySelector<HTMLInputElement>(
      'input[type="checkbox"]',
    )!;
  }

  function rewindButton(): HTMLButtonElement {
    return Array.from(container!.querySelectorAll('button')).find((el) =>
      /rewind/i.test(el.textContent || ''),
    ) as HTMLButtonElement;
  }

  it('keeps the files by default and shows what reverting would undo', async () => {
    const rewind = vi.fn().mockResolvedValue(undefined);
    await mount(rewind, withDiffStats, blocks, 'daemon-B');

    expect(revertFilesBox().checked).toBe(false);
    expect(revertFilesBox().disabled).toBe(false);
    expect(container!.textContent).toContain(
      '2 files changed since this point (+5 −1)',
    );
    await act(async () => {
      rewindButton().click();
    });
    expect(rewind).toHaveBeenCalledWith('p1', { rewindFiles: false });
  });

  it('reverts the files only after the user opts in', async () => {
    const rewind = vi.fn().mockResolvedValue(undefined);
    await mount(rewind, withDiffStats, blocks, 'daemon-B');

    act(() => {
      revertFilesBox().click();
    });
    expect(revertFilesBox().checked).toBe(true);
    await act(async () => {
      rewindButton().click();
    });
    expect(rewind).toHaveBeenCalledWith('p1', { rewindFiles: true });
  });

  it('leaves Space on the focused checkbox to the checkbox, not the list', async () => {
    const rewind = vi.fn().mockResolvedValue(undefined);
    await mount(rewind, withDiffStats, blocks, 'daemon-B');
    // Highlight the other turn without committing it.
    press('ArrowUp');

    revertFilesBox().focus();
    const space = new KeyboardEvent('keydown', {
      key: ' ',
      bubbles: true,
      cancelable: true,
    });
    act(() => {
      revertFilesBox().dispatchEvent(space);
    });

    // The browser may toggle the box, and the highlighted turn is not picked.
    expect(space.defaultPrevented).toBe(false);
    await act(async () => {
      rewindButton().click();
    });
    expect(rewind).toHaveBeenCalledWith('p1', { rewindFiles: false });
  });

  it('cannot revert files at a point that changed none, even after opting in elsewhere', async () => {
    const rewind = vi.fn().mockResolvedValue(undefined);
    await mount(rewind, withDiffStats, blocks, 'daemon-B');
    act(() => {
      revertFilesBox().click();
    });

    // Pick the earlier turn, whose snapshot changed no files.
    press('ArrowUp');
    press('Enter');
    expect(container!.textContent).toContain(
      'No file changes since this point',
    );
    expect(revertFilesBox().disabled).toBe(true);
    expect(revertFilesBox().checked).toBe(false);
    await act(async () => {
      rewindButton().click();
    });
    expect(rewind).toHaveBeenCalledWith('p0', { rewindFiles: false });
  });
});
