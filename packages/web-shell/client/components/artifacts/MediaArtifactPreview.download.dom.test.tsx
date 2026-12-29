/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// @vitest-environment jsdom
import { Blob as NodeBlob } from 'node:buffer';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../../i18n';
import { installBridge } from '../../test/download-bridge';
import { MediaArtifactPreview } from './MediaArtifactPreview';

describe.each([
  ['img', 'plot.png', 'image/png'],
  ['video', 'clip.mp4', 'video/mp4'],
])('%s artifact downloads', (tag, name, mimeType) => {
  let host: HTMLDivElement;
  let root: Root;
  const readFileBytes = vi.fn();

  beforeEach(async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.stubGlobal('Blob', NodeBlob);
    vi.stubGlobal(
      'URL',
      class extends URL {
        static override createObjectURL = vi.fn(() => 'blob:media');
        static override revokeObjectURL = vi.fn();
      },
    );
    host = document.createElement('div');
    root = createRoot(host);
    readFileBytes.mockReset().mockResolvedValue({
      contentBase64: 'AP+A',
      offset: 0,
      sizeBytes: 3,
      returnedBytes: 3,
    });
    const workspacePath = `results/${name}`;
    const videoArtifact = {
      id: 'clip',
      title: 'Clip',
      workspacePath,
      mimeType,
      kind: 'video',
      storage: 'workspace',
      source: 'tool',
      status: 'available',
      retention: 'ephemeral',
      clientRetained: false,
      createdAt: '2026-08-03T00:00:00.000Z',
      updatedAt: '2026-08-03T00:00:00.000Z',
    } as const;
    await act(async () =>
      root.render(
        <I18nProvider language="en">
          <MediaArtifactPreview
            workspacePath={workspacePath}
            mimeType={mimeType}
            videoArtifact={tag === 'video' ? videoArtifact : undefined}
            workspaceActions={{
              stat: vi.fn().mockResolvedValue({
                type: 'file',
                sizeBytes: 3,
                modifiedMs: 1,
              }),
              readFileBytes,
              readWorkspaceFile: vi.fn(),
              listDirectory: vi.fn(),
              listScheduledTasks: vi.fn(),
              updateScheduledTask: vi.fn(),
              deleteScheduledTask: vi.fn(),
            }}
          />
        </I18nProvider>,
      ),
    );
  });

  afterEach(() => {
    act(() => root.unmount());
    vi.unstubAllGlobals();
  });

  async function clickDownload() {
    const link = host.querySelector<HTMLAnchorElement>('a[download]')!;
    expect(link.download).toBe(name);
    expect(link.getAttribute('href')).toBe('blob:media');
    const click = new Event('click', { bubbles: true, cancelable: true });
    await act(async () => {
      link.dispatchEvent(click);
    });
    return click.defaultPrevented;
  }

  it('leaves the browser download intact without the Android bridge', async () => {
    expect(await clickDownload()).toBe(false);
    expect(host.querySelector('[role="alert"]')).toBeNull();
  });

  it('retries the original bytes on Android without losing the preview', async () => {
    const { bridge, frames, reply } = installBridge(false);
    const media = host.querySelector(tag);
    expect(media?.getAttribute('src')).toBe('blob:media');
    expect(await clickDownload()).toBe(true);
    expect(
      JSON.parse(String(bridge.postMessage.mock.calls[0]![0])),
    ).toMatchObject({ op: 'begin', name, mime: mimeType, size: 3 });
    expect(Array.from(frames[0]!.slice(36))).toEqual([0, 255, 128]);
    await act(async () => reply('error', { error: 'Write failed' }));
    expect(host.querySelector('[role="alert"]')?.textContent).toContain(
      'Write failed',
    );
    expect(host.querySelector(tag)).toBe(media);
    expect(await clickDownload()).toBe(true);
    await act(async () => reply('saved'));
    expect(frames).toHaveLength(2);
    expect(Array.from(frames[1]!.slice(36))).toEqual([0, 255, 128]);
    expect(readFileBytes).toHaveBeenCalledOnce();
    expect(host.querySelector('[role="alert"]')).toBeNull();
  });
});
