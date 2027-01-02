/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import type { DaemonSessionArtifact } from '@qwen-code/sdk/daemon';
import { publishedPreviewUrl } from './artifactUtils';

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

describe('publishedPreviewUrl', () => {
  it('returns published HTML/link URLs without rejecting query or fragment', () => {
    expect(publishedPreviewUrl(publication)).toBe('https://site.test/app/');
    expect(publishedPreviewUrl({ ...publication, kind: 'link' })).toBe(
      'https://site.test/app/',
    );
    expect(
      publishedPreviewUrl({ ...publication, url: 'https://site.test/?key=x' }),
    ).toBe('https://site.test/?key=x');
    expect(
      publishedPreviewUrl({
        ...publication,
        url: 'https://site.test/#section',
      }),
    ).toBe('https://site.test/#section');
  });

  it.each([
    ['snapshot', { metadata: { artifactType: 'web_preview_snapshot' } }],
    ['non-published storage', { storage: 'external_url' }],
    ['non-tool source', { source: 'hook' }],
    ['non-Artifact tool', { toolName: 'record_artifact' }],
    ['unavailable status', { status: 'missing' }],
    ['non-html kind', { kind: 'image' }],
    ['missing url', { url: undefined }],
    ['empty url', { url: '' }],
  ] as const)('rejects %s', (_label, override) => {
    expect(
      publishedPreviewUrl({ ...publication, ...override }),
    ).toBeUndefined();
  });
});
