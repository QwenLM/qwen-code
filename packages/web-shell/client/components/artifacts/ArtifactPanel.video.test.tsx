// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { I18nProvider } from '../../i18n';
import { ArtifactPanel } from './ArtifactPanel';

vi.mock('@qwen-code/web-shell/daemon-react-sdk', async (original) => ({
  ...(await original<typeof import('@qwen-code/web-shell/daemon-react-sdk')>()),
  useActions: () => ({}),
  useWorkspace: () => ({
    client: {},
    capabilities: {
      features: [],
      workspaceCwd: '/primary',
      workspaces: [
        { id: 'primary-id', cwd: '/primary', primary: true, trusted: true },
      ],
    },
  }),
  useConnection: () => ({ sessionId: 'session-1', clientId: 'client-1' }),
  useWorkspaceActions: () => ({
    stat: async () => ({ type: 'file', sizeBytes: 4, modifiedMs: 1 }),
    readFileBytes: async () => ({
      contentBase64: 'dGVzdA==',
      offset: 0,
      returnedBytes: 4,
      sizeBytes: 4,
    }),
  }),
}));
afterEach(() => {
  vi.unstubAllGlobals();
});
it.each([
  ['mp4', 'video/mp4'],
  ['mov', 'video/quicktime'],
])(
  'previews %s video and retains download after a decoder error',
  async (ext, mimeType) => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.stubGlobal(
      'URL',
      class extends URL {
        static override createObjectURL = vi.fn(() => 'blob:video-preview');
        static override revokeObjectURL = vi.fn();
      },
    );
    const container = document.createElement('div');
    const root = createRoot(container);
    const artifact = {
      id: 'clip',
      kind: 'video' as const,
      mimeType,
      workspacePath: 'generated-videos/clip.' + ext,
      storage: 'workspace' as const,
      source: 'tool' as const,
      status: 'available' as const,
      title: 'Clip',
      retention: 'ephemeral' as const,
      clientRetained: false,
      createdAt: '2026-08-03T00:00:00.000Z',
      updatedAt: '2026-08-03T00:00:00.000Z',
    };
    try {
      await act(async () =>
        root.render(
          <I18nProvider language="en">
            <ArtifactPanel
              artifacts={[artifact]}
              tabs={[
                {
                  id: 'artifact:clip',
                  kind: 'artifact',
                  title: 'Clip',
                  artifactId: 'clip',
                  workspaceCwd: '/primary',
                  workspaceId: 'primary-id',
                },
              ]}
              activeTabId="artifact:clip"
              reviewChanges={[]}
              selectedReviewPath={null}
              onSelectTab={vi.fn()}
              onCloseTab={vi.fn()}
              onOpenFilePreview={vi.fn()}
              onClose={vi.fn()}
            />
          </I18nProvider>,
        ),
      );
      const player = container.querySelector('video');
      expect(player?.controls).toBe(true);
      expect(player?.autoplay).toBe(false);
      const downloads = container.querySelectorAll('a[download]');
      expect(downloads).toHaveLength(1);
      expect(downloads[0]?.getAttribute('download')).toBe('clip.' + ext);
      expect(downloads[0]?.getAttribute('href')).toBe(
        player?.getAttribute('src'),
      );
      expect(downloads[0]?.compareDocumentPosition(player!)).toBe(
        Node.DOCUMENT_POSITION_FOLLOWING,
      );
      const bridge = {
        onmessage: null as ((event: MessageEvent<string>) => void) | null,
        postMessage: vi.fn((data: string) => {
          const { id } = JSON.parse(data);
          bridge.onmessage!(
            new MessageEvent('message', { data: `${id}:cancelled` }),
          );
        }),
      };
      vi.stubGlobal('QwenAndroidSave', bridge);
      await act(async () => {
        const click = new MouseEvent('click', {
          bubbles: true,
          cancelable: true,
        });
        downloads[0]!.dispatchEvent(click);
        expect(click.defaultPrevented).toBe(true);
      });
      expect(JSON.parse(bridge.postMessage.mock.calls[0]![0])).toMatchObject({
        name: 'clip.' + ext,
        size: 4,
        mime: mimeType,
      });
      act(() => {
        player!.dispatchEvent(new Event('error'));
      });
      expect(container.querySelector('video')).toBeNull();
      expect(container.textContent).toContain('Download');
    } finally {
      act(() => root.unmount());
    }
    expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:video-preview');
  },
);
