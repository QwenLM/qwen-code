/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { SessionArtifactStore } from './sessionArtifacts.js';

describe('SessionArtifactStore published reports', () => {
  let workspace: string;
  beforeEach(async () => {
    workspace = await fs.mkdtemp(
      path.join(await fs.realpath(os.tmpdir()), 'qwen-published-artifacts-'),
    );
  });
  afterEach(async () => {
    await fs.rm(workspace, { recursive: true, force: true });
  });

  it('normalizes published report titles before artifact validation', async () => {
    const store = new SessionArtifactStore({
      sessionId: 'published-title',
      workspaceCwd: workspace,
    });
    const url = 'https://example.com/reports/family/index.html';
    await expect(
      store.registerPublishedReport(url, 'Family 👨‍👩‍👧 budget', 'client-a'),
    ).resolves.toMatchObject({ changes: [{ action: 'created' }] });
    const saved = (await store.list()).artifacts.find((a) => a.url === url);
    expect(saved?.title).toBe('Family 👨👩👧 budget');
    const controlUrl = 'https://example.com/reports/control/index.html';
    await expect(
      store.registerPublishedReport(
        controlUrl,
        'Report\x07 with\u200bzero\ufeff',
        'client-a',
      ),
    ).resolves.toMatchObject({ changes: [{ action: 'created' }] });
    expect(
      (await store.list()).artifacts.find((a) => a.url === controlUrl)?.title,
    ).toBe('Report withzero');
    const longUrl = 'https://example.com/reports/long/index.html';
    await expect(
      store.registerPublishedReport(longUrl, '😀'.repeat(150), 'client-a'),
    ).resolves.toMatchObject({ changes: [{ action: 'created' }] });
    const longTitle = (await store.list()).artifacts.find(
      (a) => a.url === longUrl,
    )?.title;
    expect(longTitle?.length).toBeLessThanOrEqual(200);
    expect(longTitle).toBe('😀'.repeat(100));
    const markupUrl = 'https://example.com/reports/markup/index.html';
    await expect(
      store.registerPublishedReport(markupUrl, '<b>unsafe</b>', 'client-a'),
    ).resolves.toMatchObject({ changes: [{ action: 'created' }] });
    expect(
      (await store.list()).artifacts.find((a) => a.url === markupUrl)?.title,
    ).toBe('Report');
  });

  it.each([
    ['A'.repeat(199) + '📊', 'A'.repeat(199)],
    ['A'.repeat(198) + '📊', 'A'.repeat(198) + '📊'],
    ['Revenue\ud83d', 'Revenue'],
    ['\u200b'.repeat(200) + 'Revenue', 'Revenue'],
    ['\u2060'.repeat(200) + 'Revenue', 'Report'],
    ['\u2800'.repeat(200) + 'Revenue', 'Report'],
    ['\u00ad'.repeat(200) + 'Revenue', 'Report'],
    ['Revenue < Forecast', 'Report'],
    ['Q1 &amp; Q2', 'Report'],
  ])('keeps display title %# visible and intact', async (title, expected) => {
    const store = new SessionArtifactStore({
      sessionId: 'published-title',
      workspaceCwd: workspace,
    });
    const url = 'https://example.com/reports/title/index.html';
    await store.registerPublishedReport(url, title);
    expect((await store.list()).artifacts).toMatchObject([
      { url, title: expected },
    ]);
  });

  it('rejects non-publication URL schemes', () => {
    const store = new SessionArtifactStore({
      sessionId: 'published-url',
      workspaceCwd: workspace,
    });
    for (const url of [
      'http://example.com/reports/index.html',
      'javascript:alert(1)',
      'data:text/html,report',
    ])
      expect(() => store.registerPublishedReport(url, 'Report')).toThrow(
        'Invalid publication URL',
      );
  });

  it('separates published-report duplicate and capacity rejections', async () => {
    const store = new SessionArtifactStore({
      sessionId: 'published-capacity',
      workspaceCwd: workspace,
      maxArtifacts: 1,
    });
    const first = 'https://example.com/reports/one/index.html';
    await expect(
      store.registerPublishedReport(first, 'one', 'client-a'),
    ).resolves.toMatchObject({
      changes: [{ action: 'created' }],
    });
    await expect(
      store.registerPublishedReport(first, 'one-again', 'client-a'),
    ).rejects.toThrow('Cannot register without replacing another artifact');
    await expect(
      store.registerPublishedReport(
        'https://example.com/reports/two/index.html',
        'two',
        'client-a',
      ),
    ).rejects.toThrow('Artifact store is full');
    expect((await store.list()).artifacts).toMatchObject([
      { url: first, storage: 'published' },
    ]);
  });
});
