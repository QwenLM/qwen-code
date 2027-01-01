/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type React from 'react';
import { render } from 'ink-testing-library';
import { describe, expect, it, vi } from 'vitest';
import { ErrorMessage, InfoMessage } from './StatusMessages.js';
import { ConfigContext } from '../../contexts/ConfigContext.js';
import { SettingsContext } from '../../contexts/SettingsContext.js';
import { recordRenderedBannerContextFiles } from '../../utils/system-notice.js';
import type { Config } from '@qwen-code/qwen-code-core';
import type { LoadedSettings } from '../../../config/settings.js';
import { initializeI18n, setLanguageAsync, t } from '../../../i18n/index.js';
import { parseAndFormatApiError } from '@qwen-code/qwen-code-core/utils/errorParsing.js';

const mockLink = vi.fn(
  ({ children }: { children: React.ReactNode; url: string }): React.ReactNode =>
    children,
);

vi.mock('ink-link', () => ({
  default: (props: { children: React.ReactNode; url: string }) =>
    mockLink(props),
}));

describe('InfoMessage', () => {
  it('renders the shared quota guidance in the CLI language', async () => {
    await initializeI18n('zh');
    const { lastFrame, unmount } = render(
      <ErrorMessage
        text={parseAndFormatApiError(
          {
            message: 'quota fallback',
            status: 402,
            subscriptionQuota: {
              type: 'subscription_quota',
              memberType: 'plus',
              resetAt: Math.floor(Date.now() / 1000) + 3 * 3600,
            },
          },
          undefined,
          t,
        )}
      />,
    );
    try {
      expect(lastFrame()).toContain('周额度已用完');
      expect(lastFrame()).toContain('3小时后恢复');
      expect(lastFrame()).toContain('/upgrade');
    } finally {
      unmount();
      await setLanguageAsync('en');
    }
  });
  it('renders all four subscription summary lines without truncating commands', () => {
    const { lastFrame, unmount } = render(
      <InfoMessage
        presentation="subscription-success"
        text={
          '✓ Signed in successfully · user@example.com\n✓ Current plan: Qwen Plus. Qwen Code is ready.\n  Model: qwen3.8-flash\n  Common commands: /usage   /upgrade   /model   /status   /logout'
        }
      />,
    );
    expect(lastFrame()).toContain('Signed in successfully · user@example.com');
    expect(lastFrame()).toContain('Current plan: Qwen Plus');
    expect(lastFrame()).toContain('Model: qwen3.8-flash');
    expect(lastFrame()).toContain(
      '/usage   /upgrade   /model   /status   /logout',
    );
    unmount();
  });

  it('renders a clickable link label when link metadata is provided', () => {
    const url = 'https://example.com/report';
    const { lastFrame } = render(
      <InfoMessage
        text="To submit your bug report, please open the following URL in your browser:"
        linkUrl={url}
        linkText="Open GitHub bug report form"
      />,
    );

    expect(lastFrame()).toContain(
      'To submit your bug report, please open the following URL in your browser:',
    );
    expect(lastFrame()).toContain('Open GitHub bug report form');
    expect(mockLink).toHaveBeenCalledWith({
      children: expect.anything(),
      url,
    });
  });

  it('renders extension updates as a quiet interactive bar without bullet circles', () => {
    const { lastFrame, unmount } = render(
      <InfoMessage text='You have 1 extension with an update available, run "/extensions list" for more information.' />,
    );
    const frame = lastFrame() ?? '';
    expect(frame).toContain('update');
    expect(frame).toContain('1 extension available');
    expect(frame).toContain('/extensions list');
    expect(frame).toContain('×');
    expect(frame).not.toContain('●');
    unmount();
  });

  it('renders Read context files as a compact quiet summary without bullet circles', () => {
    const { lastFrame, unmount } = render(
      <InfoMessage
        text="Read context files: /repo/AGENTS.md, /repo/docs/guide.md"
        workingDirectory="/repo"
      />,
    );
    const frame = lastFrame() ?? '';
    expect(frame).toContain('context');
    expect(frame).toContain('AGENTS.md · docs/guide.md');
    expect(frame).not.toContain('●');
    unmount();
  });

  it('collapses 4-line model switch receipts into one structured line by default', () => {
    const { lastFrame, unmount } = render(
      <InfoMessage
        text={
          'authType: anthropic\nUsing model: claude-opus-5-5\nProvider: IdeaLab\nBase URL: https://idealab.alibaba-inc.com/api/anthropic\nAPI key: sk-…1234'
        }
      />,
    );
    const frame = lastFrame() ?? '';
    expect(frame).toContain('model');
    expect(frame).toContain(
      'Switched to claude-opus-5-5 · anthropic (IdeaLab)',
    );
    expect(frame).toContain('▸');
    expect(frame).not.toContain('Base URL');
    expect(frame).not.toContain('API key');
    unmount();
  });

  it('renders git-clone app updates in the unified single-line update style', () => {
    const { lastFrame, unmount } = render(
      <InfoMessage
        text={
          'Qwen Code update available! 0.34.0 → 0.35.0\nRunning from a local git clone. Please update with "git pull".'
        }
      />,
    );
    const frame = lastFrame() ?? '';
    expect(frame).toContain('update');
    expect(frame).toContain('0.34.0 → 0.35.0 available (git pull)');
    expect(frame).toContain('×');
    expect(frame).not.toContain('Running from a local git clone');
    unmount();
  });

  it('renders multi-line command reports at the normal baseline without an info tag gutter', () => {
    const { lastFrame, unmount } = render(
      <InfoMessage
        text={
          'Installed Extensions (1 total, 1 active)\n  ✓ demo-ext (v1.0.0)\n    Enabled'
        }
      />,
    );
    const frame = lastFrame() ?? '';
    expect(frame).toContain('Installed Extensions (1 total, 1 active)');
    expect(frame).toContain('demo-ext (v1.0.0)');
    expect(frame).not.toMatch(/^\s*info\s+Installed Extensions/m);
    unmount();
  });

  it('still renders context-files notice when banner painted before lazy context discovery', () => {
    const config = {
      getTargetDir: () => '/repo',
      getScreenReader: () => false,
      getContextFilePaths: () => ['/repo/AGENTS.md'],
    } as unknown as Config;
    const settings = {
      merged: { ui: { hideBanner: false } },
    } as LoadedSettings;
    // Simulate Ink <Static> painting AppHeader at boot before lazy discovery.
    recordRenderedBannerContextFiles(config, []);

    const { lastFrame, unmount } = render(
      <SettingsContext.Provider value={settings}>
        <ConfigContext.Provider value={config}>
          <InfoMessage text="Read context files: /repo/AGENTS.md" />
        </ConfigContext.Provider>
      </SettingsContext.Provider>,
    );
    const frame = lastFrame() ?? '';
    expect(frame).toContain('context');
    expect(frame).toContain('AGENTS.md');
    unmount();
  });

  it('deduplicates context-files notice when the banner actually painted those files', () => {
    const config = {
      getTargetDir: () => '/repo',
      getScreenReader: () => false,
      getContextFilePaths: () => ['/repo/AGENTS.md'],
    } as unknown as Config;
    const settings = {
      merged: { ui: { hideBanner: false } },
    } as LoadedSettings;
    recordRenderedBannerContextFiles(config, ['/repo/AGENTS.md']);

    const { lastFrame, unmount } = render(
      <SettingsContext.Provider value={settings}>
        <ConfigContext.Provider value={config}>
          <InfoMessage text="Read context files: /repo/AGENTS.md" />
        </ConfigContext.Provider>
      </SettingsContext.Provider>,
    );
    expect((lastFrame() ?? '').trim()).toBe('');
    unmount();
  });
});
