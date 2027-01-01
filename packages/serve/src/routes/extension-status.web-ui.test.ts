/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { Extension } from '@qwen-code/qwen-code-core';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { toExtensionEntry } from './extension-status.js';

describe('toExtensionEntry webUi projection', () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-serve-ext-webui-'));
    fs.mkdirSync(path.join(tempDir, 'ui'), { recursive: true });
    fs.writeFileSync(path.join(tempDir, 'ui', 'view.html'), '<p>panel</p>');
    fs.writeFileSync(path.join(tempDir, 'GUIDE.md'), '# Guide\nDetails.');
  });

  afterEach(() => {
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it('omits webUi fields cleanly when an extension declares no webUi', () => {
    const ext = {
      id: 'plain',
      name: 'plain',
      version: '1.0.0',
      isActive: true,
      path: tempDir,
      config: { name: 'plain', version: '1.0.0' },
      contextFiles: [],
    } as unknown as Extension;

    const entry = toExtensionEntry(ext);
    expect('webUiPanelCount' in entry.capabilities).toBe(false);
    expect('webUiPanels' in (entry.details ?? {})).toBe(false);
    expect('webUiDetailMarkdown' in (entry.details ?? {})).toBe(false);
  });

  it('projects declarative webUi panel metadata and bounded detail Markdown without reading panel HTML', () => {
    const ext = {
      id: 'dash',
      name: 'dash',
      version: '2.0.0',
      isActive: true,
      path: tempDir,
      config: {
        name: 'dash',
        version: '2.0.0',
        webUi: {
          detailMarkdown: 'GUIDE.md',
          panels: [
            {
              id: 'overview',
              title: 'Overview',
              description: 'Read-only metrics',
              surface: 'right-panel',
              entry: 'ui/view.html',
            },
          ],
        },
      },
      contextFiles: [],
    } as unknown as Extension;

    const entry = toExtensionEntry(ext);
    expect(entry.capabilities.webUiPanelCount).toBe(1);
    expect(entry.details?.webUiPanels).toEqual([
      {
        id: 'overview',
        title: 'Overview',
        description: 'Read-only metrics',
        surface: 'right-panel',
      },
    ]);
    expect(entry.details?.webUiDetailMarkdown).toBe('# Guide\nDetails.');
  });
});
