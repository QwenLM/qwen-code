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
  it('deduplicates startup lines and equivalent publication URLs', () => {
    expect(
      collect(
        [
          monitor(
            ' ➜  Local: http://localhost:5173/',
            'Listening on https://127.0.0.1:3000',
            'Server running at http://localhost:5173',
          ),
        ],
        [publication, { ...publication, url: 'https://SITE.test:443/app/' }],
      ),
    ).toEqual([
      ['monitor', 'http://localhost:5173/'],
      ['monitor', 'https://127.0.0.1:3000/'],
      ['published', 'https://site.test/app/'],
    ]);
  });
  it('keeps distinct pages from a single publisher', () => {
    const a = 'https://bucket.example.com/artifacts/a/index.html';
    const b = 'https://bucket.example.com/artifacts/b/index.html';
    expect(
      collect(
        [],
        [
          { ...publication, id: 'a', url: a },
          { ...publication, id: 'b', url: b },
        ],
      ),
    ).toEqual([
      ['published', a],
      ['published', b],
    ]);
  });
  it('recognizes Rails, webpack and Astro startup lines', () => {
    expect(
      collect([
        monitor(
          '* Listening on http://127.0.0.1:3000',
          'Loopback: http://localhost:8080/',
          ' ┃ Local http://localhost:4321/',
        ),
      ]),
    ).toEqual([
      ['monitor', 'http://127.0.0.1:3000/'],
      ['monitor', 'http://localhost:8080/'],
      ['monitor', 'http://localhost:4321/'],
    ]);
  });
  it('recognizes explicitly labelled development server addresses', () => {
    expect(
      collect([
        monitor(
          ' * Running on http://127.0.0.1:5000',
          'Starting development server at http://127.0.0.1:8000/',
          'Listening at: http://127.0.0.1:8001',
          'Available on: http://localhost:8080/',
        ),
      ]),
    ).toEqual([
      ['monitor', 'http://127.0.0.1:5000/'],
      ['monitor', 'http://127.0.0.1:8000/'],
      ['monitor', 'http://127.0.0.1:8001/'],
      ['monitor', 'http://localhost:8080/'],
    ]);
  });
  it('recognizes labelled loopback banners and normalizes wildcard hosts', () => {
    expect(
      collect([
        monitor(
          'Listening on: http://localhost:8000/',
          'Accepting connections at http://localhost:3000',
          '* Listening on http://0.0.0.0:8080',
        ),
      ]),
    ).toEqual([
      ['monitor', 'http://localhost:8000/'],
      ['monitor', 'http://localhost:3000/'],
      ['monitor', 'http://localhost:8080/'],
    ]);
  });
  it('finds loopback root URLs without a startup-word allowlist', () => {
    expect(collect([monitor(' Dev server: http://localhost:5173/')])).toEqual([
      ['monitor', 'http://localhost:5173/'],
    ]);
    expect(collect([monitor('http://localhost:3000')])).toEqual([
      ['monitor', 'http://localhost:3000/'],
    ]);
    expect(
      collect([
        monitor(
          ' App URL: http://localhost:3000',
          ' Server running at http://localhost:3001.',
          '<i> [webpack-dev-server] Loopback: http://localhost:8080/</i>',
        ),
      ]),
    ).toEqual([
      ['monitor', 'http://localhost:3001/'],
      ['monitor', 'http://localhost:8080/'],
      ['monitor', 'http://localhost:3000/'],
    ]);
  });
  it('does not let failure or request logs crowd out startup and published candidates', () => {
    expect(
      collect(
        [
          monitor(
            ...Array.from(
              { length: 5 },
              (_, index) =>
                `Failed to connect to http://localhost:${3000 + index}`,
            ),
            'GET http://localhost:3005/',
            'Not listening on http://localhost:3006/',
            'Failed to start http://localhost:3007/',
            'Error starting http://localhost:3008/',
            "Server isn't ready at http://localhost:3009/",
            'No server running at http://localhost:3010/',
            'Stopped listening on http://localhost:3011/',
            'Started a request to http://localhost:3012',
            'Running tests against http://localhost:3013',
          ),
          monitor('Local: http://localhost:5173/'),
        ],
        [publication],
      ),
    ).toEqual([
      ['monitor', 'http://localhost:5173/'],
      ['published', 'https://site.test/app/'],
    ]);
  });
  it('ignores commands, arbitrary logs, unsafe addresses and protected origins', () => {
    expect(
      collect(
        [
          monitor(
            'Failed to connect to http://localhost:3000',
            'GET http://localhost:3000/',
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
