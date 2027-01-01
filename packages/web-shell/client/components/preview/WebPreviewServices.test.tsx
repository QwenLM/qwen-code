// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type {
  DaemonSessionArtifact,
  DaemonSessionMonitorTaskStatus,
} from '@qwen-code/sdk/daemon';
import { I18nProvider } from '../../i18n';
import { WebPreviewServices } from './WebPreviewServices';

const monitorTask: DaemonSessionMonitorTaskStatus = {
  kind: 'monitor',
  id: 'task',
  command: 'npm run dev',
  label: 'dev',
  description: '',
  status: 'running',
  startTime: 0,
  runtimeMs: 1,
  eventCount: 1,
  lastEventTime: 1,
  droppedLines: 0,
  recentEvents: [{ at: 1, line: 'Local: http://localhost:5173/' }],
};

const publication: DaemonSessionArtifact = {
  id: 'site',
  kind: 'html',
  source: 'tool',
  storage: 'published',
  status: 'available',
  toolName: 'Artifact',
  title: 'Private',
  retention: 'restorable',
  clientRetained: false,
  createdAt: '',
  updatedAt: '',
  url: 'https://site.test/app/',
};

let root: Root | undefined;
let container: HTMLDivElement | undefined;

afterEach(() => {
  act(() => root?.unmount());
  root = undefined;
  container?.remove();
  container = undefined;
});

function findButton(text: string) {
  return Array.from(container!.querySelectorAll('button')).find((button) =>
    button.textContent?.includes(text),
  );
}

describe('WebPreviewServices', () => {
  it('labels monitor and published candidates with their provenance', async () => {
    const onOpen = vi.fn();
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
    await act(async () => {
      root!.render(
        <I18nProvider language="en">
          <WebPreviewServices
            sources={{
              tasks: [monitorTask],
              artifacts: [
                publication,
                {
                  ...publication,
                  id: 'other',
                  url: 'https://site.test/private-path',
                },
              ],
            }}
            baseUrl="http://127.0.0.1:4170"
            onOpen={onOpen}
          />
        </I18nProvider>,
      );
    });
    const monitorButton = findButton('http://localhost:5173');
    const publishedButton = findButton('https://site.test');
    expect(monitorButton?.textContent).toContain('Task output');
    expect(monitorButton?.textContent).not.toContain('Published');
    expect(publishedButton?.textContent).toContain('Published');
    expect(publishedButton?.textContent).not.toContain('Task output');
    expect(publishedButton?.textContent).toContain('Published #1');
    const otherButton = findButton('Published #2');
    expect(otherButton?.textContent).toContain('https://site.test');
    expect(container.textContent).not.toMatch(/private/i);
    expect(container.textContent).toContain('not a remote workspace');
    await act(async () => {
      publishedButton!.click();
    });
    expect(onOpen).toHaveBeenCalledWith('https://site.test/app/');
    await act(async () => {
      otherButton!.click();
    });
    expect(onOpen).toHaveBeenLastCalledWith('https://site.test/private-path');
  });
});
