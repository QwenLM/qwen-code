/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  isValidExtensionWebUiPanelId,
  MAX_EXTENSION_WEB_UI_HTML_BYTES,
  MAX_EXTENSION_WEB_UI_MARKDOWN_BYTES,
  MAX_EXTENSION_WEB_UI_PANELS,
  readExtensionWebUiDetailMarkdown,
  readExtensionWebUiPanelHtml,
  validateExtensionWebUiConfig,
} from './extension-web-ui.js';
import { resolveExtensionConfigLocale } from './i18n.js';

describe('extension-web-ui', () => {
  let tempDir: string;
  let extDir: string;
  let outsideDir: string;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-ext-webui-'));
    extDir = path.join(tempDir, 'my-ext');
    outsideDir = path.join(tempDir, 'outside');
    fs.mkdirSync(path.join(extDir, 'ui'), { recursive: true });
    fs.mkdirSync(outsideDir, { recursive: true });
    fs.writeFileSync(path.join(extDir, 'ui', 'dash.html'), '<h1>Hello</h1>');
    fs.writeFileSync(path.join(extDir, 'DETAIL.md'), '# Extension Guide');
    fs.writeFileSync(path.join(outsideDir, 'secret.html'), '<p>secret</p>');
  });

  afterEach(() => {
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it('validates declarative webUi config and reads bounded HTML and detail Markdown', () => {
    const webUi = {
      detailMarkdown: 'DETAIL.md',
      panels: [
        {
          id: 'metrics-view',
          title: 'Metrics',
          description: 'Read-only metrics',
          surface: 'right-panel' as const,
          entry: 'ui/dash.html',
        },
      ],
    };
    expect(() => validateExtensionWebUiConfig(webUi, extDir)).not.toThrow();
    expect(readExtensionWebUiPanelHtml(extDir, webUi.panels[0]!)).toBe(
      '<h1>Hello</h1>',
    );
    expect(readExtensionWebUiDetailMarkdown(extDir, webUi)).toBe(
      '# Extension Guide',
    );
  });

  it('rejects path traversal, absolute paths, symlink escapes, bad surfaces, and duplicate ids', () => {
    expect(() =>
      validateExtensionWebUiConfig(
        {
          panels: [
            {
              id: 'escape',
              title: 'Escape',
              surface: 'right-panel',
              entry: '../outside/secret.html',
            },
          ],
        },
        extDir,
      ),
    ).toThrow(/traverse outside/i);

    expect(() =>
      validateExtensionWebUiConfig(
        {
          panels: [
            {
              id: 'abs',
              title: 'Abs',
              surface: 'right-panel',
              entry: path.join(outsideDir, 'secret.html'),
            },
          ],
        },
        extDir,
      ),
    ).toThrow(/relative path/i);

    const symlinkPath = path.join(extDir, 'ui', 'link.html');
    fs.symlinkSync(path.join(outsideDir, 'secret.html'), symlinkPath);
    expect(() =>
      validateExtensionWebUiConfig(
        {
          panels: [
            {
              id: 'sym',
              title: 'Sym',
              surface: 'extension-detail',
              entry: 'ui/link.html',
            },
          ],
        },
        extDir,
      ),
    ).toThrow(/symlink escapes/i);

    const symlinkDir = path.join(extDir, 'linked-dir');
    fs.symlinkSync(outsideDir, symlinkDir);
    expect(() =>
      validateExtensionWebUiConfig(
        {
          panels: [
            {
              id: 'sym-parent',
              title: 'Sym Parent',
              surface: 'extension-detail',
              entry: 'linked-dir/not-created-yet.html',
            },
          ],
        },
        extDir,
      ),
    ).toThrow(/parent symlink escapes/i);

    expect(() =>
      validateExtensionWebUiConfig(
        {
          panels: [
            {
              id: 'bad-surface',
              title: 'Bad',
              surface: 'sidebar',
              entry: 'ui/dash.html',
            },
          ],
        },
        extDir,
      ),
    ).toThrow(/surface/i);

    expect(() =>
      validateExtensionWebUiConfig(
        {
          panels: [
            {
              id: 'dup',
              title: 'One',
              surface: 'right-panel',
              entry: 'ui/dash.html',
            },
            {
              id: 'dup',
              title: 'Two',
              surface: 'extension-detail',
              entry: 'ui/dash.html',
            },
          ],
        },
        extDir,
      ),
    ).toThrow(/Duplicate webUi panel id/i);

    expect(() =>
      validateExtensionWebUiConfig(
        {
          panels: Array.from(
            { length: MAX_EXTENSION_WEB_UI_PANELS + 1 },
            (_, i) => ({
              id: `panel-${i}`,
              title: `Panel ${i}`,
              surface: 'right-panel',
              entry: 'ui/dash.html',
            }),
          ),
        },
        extDir,
      ),
    ).toThrow(/exceeds maximum/i);
  });

  it('enforces maximum HTML byte limit', () => {
    const hugePath = path.join(extDir, 'ui', 'huge.html');
    fs.writeFileSync(hugePath, 'a'.repeat(MAX_EXTENSION_WEB_UI_HTML_BYTES + 1));
    expect(() =>
      readExtensionWebUiPanelHtml(extDir, {
        id: 'huge',
        title: 'Huge',
        surface: 'right-panel',
        entry: 'ui/huge.html',
      }),
    ).toThrow(/exceeds maximum allowed size/i);
  });

  it('accepts root-level filenames and directories whose names begin with ".." inside extensionDir', () => {
    fs.writeFileSync(path.join(extDir, '..notes.html'), '<p>Double dot</p>');
    fs.writeFileSync(path.join(extDir, '..guide.md'), '# Double Dot Guide');
    fs.mkdirSync(path.join(extDir, '..assets'), { recursive: true });
    fs.writeFileSync(
      path.join(extDir, '..assets', 'panel.html'),
      '<p>Asset panel</p>',
    );

    const webUi = {
      detailMarkdown: '..guide.md',
      panels: [
        {
          id: 'root-dots',
          title: 'Root Dots',
          surface: 'extension-detail' as const,
          entry: '..notes.html',
        },
        {
          id: 'dir-dots',
          title: 'Dir Dots',
          surface: 'right-panel' as const,
          entry: '..assets/panel.html',
        },
      ],
    };

    expect(() => validateExtensionWebUiConfig(webUi, extDir)).not.toThrow();
    expect(readExtensionWebUiPanelHtml(extDir, webUi.panels[0]!)).toBe(
      '<p>Double dot</p>',
    );
    expect(readExtensionWebUiPanelHtml(extDir, webUi.panels[1]!)).toBe(
      '<p>Asset panel</p>',
    );
    expect(readExtensionWebUiDetailMarkdown(extDir, webUi)).toBe(
      '# Double Dot Guide',
    );
  });

  it('rejects dangling symlinks and nonexistent paths beneath symlinked parent directories outside extensionDir', () => {
    fs.symlinkSync(
      path.join(outsideDir, 'does-not-exist-yet.html'),
      path.join(extDir, 'ui', 'dangling.html'),
    );
    fs.symlinkSync(outsideDir, path.join(extDir, 'linked-dir'));

    expect(() =>
      validateExtensionWebUiConfig(
        {
          panels: [
            {
              id: 'dangling',
              title: 'Dangling',
              surface: 'right-panel',
              entry: 'ui/dangling.html',
            },
          ],
        },
        extDir,
      ),
    ).toThrow(/symlink escapes/i);

    expect(() =>
      validateExtensionWebUiConfig(
        {
          panels: [
            {
              id: 'deep-escape',
              title: 'Deep Escape',
              surface: 'right-panel',
              entry: 'linked-dir/nonexistent-sub/future.html',
            },
          ],
        },
        extDir,
      ),
    ).toThrow(/parent symlink escapes/i);
  });

  it('accepts symlinks that stay inside extensionDir and rejects directories masquerading as HTML without leaking host paths', () => {
    fs.mkdirSync(path.join(extDir, 'ui', 'fake.html'), { recursive: true });
    fs.writeFileSync(path.join(extDir, 'ui', 'real.html'), '<h1>Real</h1>');
    fs.symlinkSync(
      path.join(extDir, 'ui', 'real.html'),
      path.join(extDir, 'ui', 'alias.html'),
    );

    expect(
      readExtensionWebUiPanelHtml(extDir, {
        id: 'alias',
        title: 'Alias',
        surface: 'extension-detail',
        entry: 'ui/alias.html',
      }),
    ).toBe('<h1>Real</h1>');

    let dirError: unknown;
    try {
      readExtensionWebUiPanelHtml(extDir, {
        id: 'dir-entry',
        title: 'Dir Entry',
        surface: 'extension-detail',
        entry: 'ui/fake.html',
      });
    } catch (error) {
      dirError = error;
    }
    expect(dirError).toBeInstanceOf(Error);
    expect((dirError as Error).message).toMatch(/regular file/i);
    expect((dirError as Error).message).not.toContain(extDir);
  });

  it('returns undefined when detailMarkdown exceeds MAX_EXTENSION_WEB_UI_MARKDOWN_BYTES', () => {
    fs.writeFileSync(
      path.join(extDir, 'HUGE.md'),
      'a'.repeat(MAX_EXTENSION_WEB_UI_MARKDOWN_BYTES + 1),
    );
    expect(
      readExtensionWebUiDetailMarkdown(extDir, {
        detailMarkdown: 'HUGE.md',
      }),
    ).toBeUndefined();
  });

  it('validates panel ids and rejects null/array webUi title or description after locale resolution', () => {
    expect(isValidExtensionWebUiPanelId('metrics-v1.0')).toBe(true);
    expect(isValidExtensionWebUiPanelId('../escape')).toBe(false);
    expect(isValidExtensionWebUiPanelId('UpperCase')).toBe(false);

    const nullTitleResolved = resolveExtensionConfigLocale(
      {
        name: 'bad-ext',
        version: '1.0.0',
        webUi: {
          panels: [
            {
              id: 'p1',
              title: null as unknown as string,
              surface: 'right-panel',
              entry: 'ui/p1.html',
            },
          ],
        },
      },
      'en',
    );
    expect(() =>
      validateExtensionWebUiConfig(nullTitleResolved.webUi, extDir),
    ).toThrow(/title/i);

    const arrayTitleResolved = resolveExtensionConfigLocale(
      {
        name: 'bad-ext',
        version: '1.0.0',
        webUi: {
          panels: [
            {
              id: 'p1',
              title: ['Not a string'] as unknown as string,
              description: ['Not a string'] as unknown as string,
              surface: 'right-panel',
              entry: 'ui/p1.html',
            },
          ],
        },
      },
      'en',
    );
    expect(() =>
      validateExtensionWebUiConfig(arrayTitleResolved.webUi, extDir),
    ).toThrow(/title/i);
  });
});
