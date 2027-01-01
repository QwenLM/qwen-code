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
  MAX_EXTENSION_WEB_UI_HTML_BYTES,
  MAX_EXTENSION_WEB_UI_PANELS,
  readExtensionWebUiDetailMarkdown,
  readExtensionWebUiPanelHtml,
  validateExtensionWebUiConfig,
} from './extension-web-ui.js';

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
});
