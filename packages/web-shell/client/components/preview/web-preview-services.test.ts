/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import type {
  DaemonSessionArtifact,
  DaemonSessionMonitorTaskStatus,
} from '@qwen-code/sdk/daemon';
import {
  webPreviewServices,
  type PreviewSources,
} from './web-preview-services';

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
function monitor(...lines: string[]): DaemonSessionMonitorTaskStatus {
  return {
    kind: 'monitor',
    id: 'task',
    command: 'Local: http://localhost:9000',
    label: 'monitor',
    description: '',
    status: 'running',
    startTime: 0,
    runtimeMs: 1,
    eventCount: lines.length,
    lastEventTime: 1,
    droppedLines: 0,
    recentEvents: lines.map((line) => ({ at: 1, line })),
  };
}
function collect(
  tasks: PreviewSources['tasks'],
  artifacts: PreviewSources['artifacts'] = [],
) {
  return webPreviewServices(
    { tasks, artifacts },
    'https://shell.test',
    'http://127.0.0.1:4170',
  ).map(({ source, url }) => [source, url.href]);
}

describe('web preview services', () => {
  it('takes explicit startup lines and one publication per origin', () => {
    expect(
      collect(
        [
          monitor(
            ' ➜  Local: http://localhost:5173/',
            'Listening on https://127.0.0.1:3000',
            'Server running at http://localhost:5173',
          ),
        ],
        [publication, { ...publication, url: 'https://site.test/other' }],
      ),
    ).toEqual([
      ['monitor', 'http://localhost:5173/'],
      ['monitor', 'https://127.0.0.1:3000/'],
      ['published', 'https://site.test/app/'],
    ]);
  });
  it('recognizes Rails, webpack and Astro startup lines', () => {
    expect(
      collect([
        monitor(
          '* Listening on http://127.0.0.1:3000',
          'Loopback: http://localhost:8080/',
          'Local http://localhost:4321/',
        ),
      ]),
    ).toEqual([
      ['monitor', 'http://127.0.0.1:3000/'],
      ['monitor', 'http://localhost:8080/'],
      ['monitor', 'http://localhost:4321/'],
    ]);
  });
  it('ignores commands, arbitrary logs, unsafe addresses and protected origins', () => {
    expect(
      collect(
        [
          monitor(
            'http://localhost:3000',
            'Local: http://localhost:4170',
            'Local: http://localhost:0',
            'Local: http://localhost:99999',
            'Local: http://localhost:3000/?token=x',
            'Local: http://localhost:3000@evil.test',
            'Local: http://host.test:4000',
            '* Listening on http://host.test:3000',
            '* Listening on http://localhost',
            'Local: http://localhost:3000/private',
          ),
        ],
        [
          'http://shell.test',
          'https://user:pw@site.test',
          'https://site.test/?key=x',
          'https://site.test/#secret',
          'file:///tmp/index.html',
        ].map((url) => ({ ...publication, url })),
      ),
    ).toEqual([]);
  });
  it('rejects settled, delegated and MCP tasks and non-live artifacts', () => {
    const task = monitor('Local: http://localhost:5173/');
    expect(
      collect(
        [
          { ...task, status: 'completed' },
          { ...task, ownerAgentId: 'agent' },
          {
            ...task,
            source: { type: 'mcp_events', server: 'test', event: 'output' },
          },
        ],
        [
          {
            ...publication,
            metadata: { artifactType: 'web_preview_snapshot' },
          },
          { ...publication, storage: 'external_url' },
          { ...publication, toolName: 'record_artifact' },
          { ...publication, status: 'missing' },
          { ...publication, kind: 'image' },
          { ...publication, source: 'hook' },
          { ...publication, url: '' },
        ],
      ),
    ).toEqual([]);
  });
  it('bounds results and never retains the previous session', () => {
    expect(
      collect([
        monitor(
          ...Array.from(
            { length: 7 },
            (_, i) => `Local: http://localhost:300${i}`,
          ),
        ),
      ]),
    ).toHaveLength(5);
    expect(collect([])).toEqual([]);
  });
  it('caps published targets and gives monitor matches priority', () => {
    const publications = Array.from({ length: 7 }, (_, index) => ({
      ...publication,
      id: `site-${index}`,
      url: `https://site${index}.test/app/`,
    }));
    expect(collect([], publications)).toHaveLength(5);
    const mixed = collect(
      [monitor('Local: http://localhost:3001', 'Local: http://localhost:3002')],
      publications.slice(0, 6),
    );
    expect(mixed).toHaveLength(5);
    expect(mixed.slice(0, 2)).toEqual([
      ['monitor', 'http://localhost:3001/'],
      ['monitor', 'http://localhost:3002/'],
    ]);
  });
  it('treats missing or empty recentEvents as no monitor candidates', () => {
    const silent = monitor();
    expect(
      collect(
        [
          { ...silent, recentEvents: undefined },
          { ...silent, recentEvents: [] },
        ],
        [publication],
      ),
    ).toEqual([['published', 'https://site.test/app/']]);
  });
});
