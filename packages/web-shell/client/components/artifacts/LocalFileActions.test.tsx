// @vitest-environment jsdom
import { Blob as NodeBlob } from 'node:buffer';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../../i18n';
import type { ArtifactWorkspaceActions } from './artifact-workspace-target';
import { LocalFileActions } from './LocalFileActions';

const path = 'generated-videos/dog.mp4';
let root: Root;
let host: HTMLDivElement;
const localFileAction = vi.fn();
const readFileBytes = vi.fn();
const actions = {
  localFileAction,
  readFileBytes,
  stat: async () => ({ sizeBytes: 2 }),
} as unknown as ArtifactWorkspaceActions;

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  localFileAction.mockResolvedValue({
    applications: [
      {
        id: 'quicktime',
        name: 'QuickTime Player',
        isDefault: true,
        icon: 'YQ==',
      },
      { id: 'other', name: 'Other', isDefault: false },
    ],
  });
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

async function render(file = path, target = actions, sizeBytes?: number) {
  await act(async () =>
    root.render(
      <I18nProvider language="en">
        <LocalFileActions path={file} actions={target} sizeBytes={sizeBytes} />
      </I18nProvider>,
    ),
  );
}

async function select(label: string) {
  await act(async () => {
    host
      .querySelector('[aria-haspopup="menu"]')!
      .dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }),
      );
  });
  const item = Array.from(
    document.querySelectorAll<HTMLElement>('[role="menuitem"]'),
  ).find((node) => node.textContent === label);
  expect(item).toBeDefined();
  await act(async () => item!.click());
}

describe('LocalFileActions', () => {
  it('opens the original file with the default or selected handler and reveals it without reading a copy', async () => {
    await render();
    expect(localFileAction).toHaveBeenCalledExactlyOnceWith({
      path,
      action: 'applications',
    });
    const open = host.querySelector('button')!;
    expect(open.title).toBe('QuickTime Player');
    expect(open.querySelector('img')).not.toBeNull();
    await act(async () => open.click());
    expect(localFileAction).toHaveBeenLastCalledWith({ path, action: 'open' });
    await select('Other');
    expect(localFileAction).toHaveBeenLastCalledWith({
      path,
      action: 'open',
      applicationId: 'other',
    });
    await select('Open containing folder');
    expect(localFileAction).toHaveBeenLastCalledWith({
      path,
      action: 'reveal',
    });
    expect(readFileBytes).not.toHaveBeenCalled();
  });

  it('does not show actions for unsupported files or unavailable hosts', async () => {
    await render('script.sh');
    await render(path, { ...actions, localFileAction: undefined });
    expect(host.querySelector('button')).toBeNull();
    expect(localFileAction).not.toHaveBeenCalled();
  });

  it('keeps the default action when discovery fails and reports launch errors', async () => {
    localFileAction.mockRejectedValue(new Error('Player unavailable'));
    await render('photo.jpg');
    await act(async () => host.querySelector('button')!.click());
    expect(host.querySelector('[role="alert"]')?.textContent).toBe(
      'Player unavailable',
    );
  });

  it('keeps native actions available but prevents copying oversized files', async () => {
    const picker = vi.fn();
    vi.stubGlobal('showSaveFilePicker', picker);
    await render(path, actions, 100 * 1024 * 1024 + 1);
    await select('Save as…');
    expect(picker).not.toHaveBeenCalled();
    expect(host.querySelector('button')!.disabled).toBe(false);
    expect(
      document.querySelector('[role="menuitem"][aria-disabled="true"]')
        ?.textContent,
    ).toBe('Save as…');
  });

  it('only reads and writes a copy after choosing a destination', async () => {
    const write = vi.fn();
    const picker = vi
      .fn()
      .mockRejectedValueOnce(new DOMException('cancelled', 'AbortError'))
      .mockResolvedValue({
        createWritable: async () => new WritableStream({ write }),
      });
    vi.stubGlobal('showSaveFilePicker', picker);
    vi.stubGlobal('Blob', NodeBlob);
    readFileBytes.mockResolvedValue({
      offset: 0,
      returnedBytes: 2,
      sizeBytes: 2,
      contentBase64: 'QUI=',
    });
    await render();
    await select('Save as…');
    expect(host.querySelector('[role="alert"]')).toBeNull();
    expect(readFileBytes).not.toHaveBeenCalled();
    await select('Save as…');
    expect(picker).toHaveBeenLastCalledWith({ suggestedName: 'dog.mp4' });
    expect(Array.from(write.mock.calls[0][0])).toEqual([65, 66]);
  });
});
