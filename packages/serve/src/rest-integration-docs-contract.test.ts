/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { existsSync, readFileSync, readdirSync } from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { APPROVAL_MODES } from '@qwen-code/qwen-code-core/config/approval-mode.js';
import { REASONING_EFFORT_TIERS } from '@qwen-code/qwen-code-core/core/reasoning-effort.js';
import { SESSION_TRANSCRIPT_MAX_LIMIT } from '@qwen-code/qwen-code-core/services/session-transcript-reader.js';
import { DaemonClient, WorkspaceDaemonClient } from '@qwen-code/sdk/daemon';
// Ajv's documented entry point for draft 2020-12.
// eslint-disable-next-line import/no-internal-modules
import { Ajv2020 } from 'ajv/dist/2020.js';
import * as ts from 'typescript';
import { describe, expect, it } from 'vitest';
import { SERVE_CAPABILITY_REGISTRY } from './capabilities.js';
import {
  DEFAULT_HEARTBEAT_INTERVAL_MS,
  MAX_SUBSCRIPTIONS_PER_MUX_STREAM,
  SUBSCRIPTION_ID_RE,
  WRITER_IDLE_FORCE_CLOSE_GRACE_MS,
} from './routes/sse-events-multiplex.js';
import {
  RESTORE_LOAD_REQUEST_FIELDS,
  RESTORE_RESUME_REQUEST_FIELDS,
} from './routes/restore-request-fields.js';
import {
  MAX_BATCH_WORKSPACES,
  MAX_CATALOG_BATCH_WORKSPACES,
  MAX_MEMBER_BYTES,
  MAX_SELECTOR_CHARS,
  MAX_SESSION_LIVE_STATE_BATCH_WORKSPACES,
} from './workspace-route-runtime.js';

const REPO_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../..',
);
const GUIDE = path.join(REPO_ROOT, 'docs/developers/rest-api-integration.md');
const PROTOCOL = path.join(REPO_ROOT, 'docs/developers/qwen-serve-protocol.md');
const REFERENCE = path.join(
  REPO_ROOT,
  'docs/developers/daemon-rest-api-reference.md',
);
const OPENAPI = path.join(
  REPO_ROOT,
  'docs/developers/daemon-rest-api.openapi.json',
);
const QUICKSTART = path.join(
  REPO_ROOT,
  'docs/developers/examples/daemon-client-quickstart.md',
);
const SERVE_DIR = path.dirname(fileURLToPath(import.meta.url));

/** Operations the guide presents as the supported integration surface. */
const GUIDE_OPERATIONS: readonly string[] = [
  'GET /health',
  'GET /capabilities',
  'POST /sessions/catalog',
  'POST /session',
  'DELETE /session/:id',
  'POST /session/:id/prompt',
  'POST /session/:id/cancel',
  'POST /session/:id/retry-now',
  'GET /session/:id/events',
  'GET /session/:id/status',
  'GET /session/:id/transcript',
  'GET /session/:id/context',
  'GET /session/:id/export',
  'GET /session/:id/pending-prompts',
  'GET /session/:id/report',
  'PUT /session/:id/report',
  'DELETE /session/:id/report',
  'POST /session/:id/report/preview',
  'POST /session/:id/heartbeat',
  'PATCH /session/:id/metadata',
  'POST /session/:id/model',
  'POST /session/:id/load',
  'POST /session/:id/resume',
  'POST /session/:id/permission/:requestId',
  'POST /permission/:requestId',
  'GET /workspace/tools',
  'GET /file',
  'GET /file/bytes',
  'GET /stat',
  'GET /list',
  'GET /glob',
  'GET /workspaces/:workspace/github/prs/:number/discussion-summary',
];

const SDK_METHOD_BY_OPERATION: Readonly<Record<string, string>> = {
  'GET /health': 'DaemonClient.health',
  'GET /capabilities': 'DaemonClient.capabilities',
  'POST /sessions/catalog': 'DaemonClient.listSessionsCatalog',
  'POST /session': 'DaemonClient.createOrAttachSession',
  'DELETE /session/:id': 'DaemonClient.closeSession',
  'POST /session/:id/load': 'DaemonClient.loadSession',
  'POST /session/:id/resume': 'DaemonClient.resumeSession',
  'POST /session/:id/heartbeat': 'DaemonClient.heartbeat',
  'PATCH /session/:id/metadata': 'DaemonClient.updateSessionMetadata',
  'POST /session/:id/model': 'DaemonClient.setSessionModel',
  'GET /session/:id/status': 'DaemonClient.sessionStatus',
  'POST /session/:id/prompt': 'DaemonClient.promptNonBlocking',
  'POST /session/:id/cancel': 'DaemonClient.cancel',
  'POST /session/:id/retry-now': 'DaemonClient.retryNow',
  'GET /session/:id/events': 'DaemonClient.subscribeEvents',
  'GET /session/:id/transcript': 'DaemonClient.getSessionTranscriptPage',
  'GET /session/:id/context': 'DaemonClient.sessionContext',
  'GET /session/:id/export': 'DaemonClient.exportSession',
  'GET /session/:id/pending-prompts': 'DaemonClient.getPendingPrompts',
  'GET /session/:id/report': 'DaemonClient.sessionReport.get',
  'PUT /session/:id/report': 'DaemonClient.sessionReport.put',
  'DELETE /session/:id/report': 'DaemonClient.sessionReport.delete',
  'POST /session/:id/report/preview': 'DaemonClient.sessionReport.preview',
  'POST /session/:id/permission/:requestId':
    'DaemonClient.respondToSessionPermission',
  'POST /permission/:requestId': 'DaemonClient.respondToPermission',
  'GET /workspace/tools': 'DaemonClient.workspaceTools',
  'GET /file': 'DaemonClient.readWorkspaceFile',
  'GET /file/bytes': 'DaemonClient.readWorkspaceFileBytes',
  'GET /stat': 'DaemonClient.fileStat',
  'GET /list': 'DaemonClient.dirList',
  'GET /glob': 'DaemonClient.glob',
  'GET /workspaces/:workspace/github/prs/:number/discussion-summary':
    'WorkspaceDaemonClient.getGitHubPullRequestDiscussionSummary',
};

const HTTP_METHODS = ['get', 'post', 'patch', 'put', 'delete'] as const;
const REGISTERED_METHODS = new Set<string>([...HTTP_METHODS, 'all']);
const ROUTE_METHODS = '(GET|POST|PATCH|PUT|DELETE)';
const SCOPES = new Set([
  'process-global',
  'selected-runtime',
  'persisted-workspace',
  'live-session-owner',
  'legacy-primary',
]);
/** Media types the published document is allowed to claim. */
const CONTENT_TYPES = new Set([
  'application/json',
  'application/jsonl',
  'text/event-stream',
  'text/html',
  'text/markdown',
]);

interface OpenApiOperation {
  operationId?: string;
  requestBody?: unknown;
  parameters?: Array<{
    name?: string;
    in?: string;
    schema?: { minimum?: number; maximum?: number };
  }>;
  responses?: Record<
    string,
    { description?: string; content?: Record<string, unknown> }
  >;
  security?: Array<Record<string, unknown>>;
  externalDocs?: { url?: string };
  'x-qwen-capability'?: string | null;
  'x-qwen-scope'?: string;
  'x-qwen-stability'?: string;
  'x-qwen-sdk-method'?: string;
}

interface OpenApiDocument {
  openapi?: string;
  servers?: Array<{ url?: string }>;
  paths?: Record<
    string,
    Partial<Record<(typeof HTTP_METHODS)[number], OpenApiOperation>>
  >;
  components?: {
    schemas?: Record<string, unknown>;
    securitySchemes?: Record<string, unknown>;
  };
}

/** The Route column of a guide table row. */
function routeCell(row: string): string {
  return row.split('|')[1] ?? '';
}

/** Table rows whose Route column names at least one backticked route. */
function guideRouteRows(markdown: string): string[] {
  return markdown
    .split('\n')
    .filter(
      (line) =>
        line.startsWith('|') &&
        !line.startsWith('| **') &&
        new RegExp('`' + ROUTE_METHODS + ' \\/').test(routeCell(line)),
    );
}

function rowToOperations(row: string): string[] {
  const found: string[] = [];
  const cell = routeCell(row);
  for (const match of cell.matchAll(
    new RegExp('`' + ROUTE_METHODS + ' (\\/[^`]+)`', 'g'),
  )) {
    if (!match[1] || !match[2]) {
      continue;
    }
    found.push(`${match[1]} ${match[2]}`);
  }
  return found;
}

function guideOperations(source: string = GUIDE): string[] {
  return guideRouteRows(readFileSync(source, 'utf8')).flatMap(rowToOperations);
}

/** Collect every operation registered on an Express app or router. */
function registeredOperations(): Set<string> {
  const found = new Set<string>();
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
        continue;
      }
      if (!entry.name.endsWith('.ts') || entry.name.includes('.test.')) {
        continue;
      }
      const source = ts.createSourceFile(
        full,
        readFileSync(full, 'utf8'),
        ts.ScriptTarget.Latest,
        true,
      );
      const visit = (node: ts.Node): void => {
        if (
          ts.isCallExpression(node) &&
          ts.isPropertyAccessExpression(node.expression) &&
          ts.isIdentifier(node.expression.expression) &&
          ['app', 'router'].includes(node.expression.expression.text)
        ) {
          const method = node.expression.name.text;
          const target = node.arguments[0];
          if (
            REGISTERED_METHODS.has(method) &&
            target !== undefined &&
            ts.isStringLiteral(target) &&
            method !== 'all'
          ) {
            found.add(`${method.toUpperCase()} ${target.text}`);
          }
        }
        ts.forEachChild(node, visit);
      };
      visit(source);
    }
  };
  walk(SERVE_DIR);
  return found;
}

function openApiOperations(
  document: OpenApiDocument,
): Map<string, OpenApiOperation> {
  const found = new Map<string, OpenApiOperation>();
  for (const [openApiPath, pathItem] of Object.entries(document.paths ?? {})) {
    const expressPath = openApiPath.replace(/\{([^}]+)\}/g, ':$1');
    for (const method of HTTP_METHODS) {
      const operation = pathItem[method];
      if (operation) {
        found.set(`${method.toUpperCase()} ${expressPath}`, operation);
      }
    }
  }
  return found;
}

/**
 * GitHub heading slug, so anchor links can be checked. Matches github-slugger:
 * punctuation is dropped, but underscores survive and each space becomes one
 * hyphen (a run of spaces is not collapsed).
 */
function slug(heading: string): string {
  return heading
    .replace(/`/g, '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\p{M}\p{Pc}\- ]/gu, '')
    .trim()
    .replace(/ /g, '-');
}

/** Markdown headings outside fenced code blocks, where # starts a comment. */
function markdownHeadings(source: string): string[] {
  const headings: string[] = [];
  let fence: '`' | '~' | undefined;
  for (const line of readFileSync(source, 'utf8').split('\n')) {
    const marker = /^\s*(`{3,}|~{3,})/.exec(line)?.[1]?.[0] as
      | '`'
      | '~'
      | undefined;
    if (marker) {
      if (fence === undefined) {
        fence = marker;
      } else if (marker === fence) {
        fence = undefined;
      }
      continue;
    }
    if (fence !== undefined) {
      continue;
    }
    const match = /^#{1,6} (.+)$/.exec(line);
    if (match) {
      headings.push(match[1]);
    }
  }
  return headings;
}

function protocolHeadings(): string[] {
  return markdownHeadings(PROTOCOL);
}

function protocolAnchors(): Set<string> {
  return new Set(protocolHeadings().map((heading) => slug(heading)));
}

function collectRefs(value: unknown, found: Set<string>): void {
  if (Array.isArray(value)) {
    value.forEach((entry) => collectRefs(entry, found));
    return;
  }
  if (typeof value !== 'object' || value === null) {
    return;
  }
  for (const [key, entry] of Object.entries(value)) {
    if (key === '$ref' && typeof entry === 'string') {
      found.add(entry);
    } else {
      collectRefs(entry, found);
    }
  }
}

/** Resolve a JSON Pointer, so any in-document target is accepted. */
function resolveRef(
  document: OpenApiDocument,
  ref: string,
): Record<string, unknown> {
  let node: unknown = document;
  for (const step of ref.replace(/^#\//, '').split('/')) {
    node = (node as Record<string, unknown>)[step];
  }
  return node as Record<string, unknown>;
}

function resolvesPointer(document: unknown, ref: string): boolean {
  if (!ref.startsWith('#/')) {
    return false;
  }
  const target = ref
    .slice(2)
    .split('/')
    .reduce<unknown>((node, token) => {
      if (typeof node !== 'object' || node === null) {
        return undefined;
      }
      return (node as Record<string, unknown>)[
        token.replace(/~1/g, '/').replace(/~0/g, '~')
      ];
    }, document);
  return target !== undefined;
}

/** Every member the client exposes, including inherited accessors. */
function sdkMethods(root: object = DaemonClient.prototype): Set<string> {
  const names = new Set<string>();
  for (
    let proto: object | null = root;
    proto && proto !== Object.prototype;
    proto = Object.getPrototypeOf(proto) as object | null
  ) {
    Object.getOwnPropertyNames(proto)
      .filter((name) => name !== 'constructor')
      .forEach((name) => names.add(name));
  }
  return names;
}

describe('REST integration documentation contract', () => {
  const registered = registeredOperations();

  it('keeps the guide, OpenAPI document, and daemon registrations aligned', () => {
    const expected = [...GUIDE_OPERATIONS].sort();
    expect(guideOperations().sort()).toEqual(expected);

    const routeRows = guideRouteRows(readFileSync(GUIDE, 'utf8'));
    expect(
      routeRows.filter((row) => rowToOperations(row).length === 0),
    ).toEqual([]);

    expect(GUIDE_OPERATIONS.filter((entry) => !registered.has(entry))).toEqual(
      [],
    );

    const openApi = JSON.parse(
      readFileSync(OPENAPI, 'utf8'),
    ) as OpenApiDocument;
    expect([...openApiOperations(openApi).keys()].sort()).toEqual(expected);
  });

  it('links every guide operation to its own protocol section', () => {
    const guide = readFileSync(GUIDE, 'utf8');
    const links = guideRouteRows(guide).flatMap((row) => [
      ...routeCell(row).matchAll(/\[`([^`]+)`\]\(([^)\s]+)\)/g),
    ]);
    expect(
      links.length,
      'guide operation links must not be empty',
    ).toBeGreaterThan(0);
    expect(links.map((link) => link[1]).sort()).toEqual(
      [...GUIDE_OPERATIONS].sort(),
    );

    const headings = protocolHeadings();
    const routePattern = new RegExp('^' + ROUTE_METHODS + ' /[^`]+$');
    const routeLinks = [...guide.matchAll(/\[([^\]]+)\]\(([^)\s]+)\)/g)];
    for (const link of routeLinks) {
      const operation = link[1].replace(/^`([^`]+)`$/, '$1');
      if (!routePattern.test(operation)) {
        continue;
      }
      const ownHeadings = headings.filter((heading) =>
        heading.startsWith(`\`${operation}\``),
      );
      expect(
        ownHeadings,
        `${operation} must have exactly one heading in qwen-serve-protocol.md`,
      ).toHaveLength(1);
      expect(link[2]).toBe(`./qwen-serve-protocol.md#${slug(ownHeadings[0])}`);
    }
  });

  it('keeps the OpenAPI contract self-describing', () => {
    const openApi = JSON.parse(
      readFileSync(OPENAPI, 'utf8'),
    ) as OpenApiDocument;
    expect(openApi.openapi).toBe('3.1.0');
    const protocol = protocolHeadings();
    const capabilities = new Set(Object.keys(SERVE_CAPABILITY_REGISTRY));
    const schemes = new Set(
      Object.keys(openApi.components?.securitySchemes ?? {}),
    );
    const client = new DaemonClient({ baseUrl: 'http://127.0.0.1' });
    const methodsByClient = {
      DaemonClient: new Set([
        ...sdkMethods(DaemonClient.prototype),
        ...Object.entries(client.sessionReport)
          .filter(([, method]) => typeof method === 'function')
          .map(([method]) => `sessionReport.${method}`),
      ]),
      WorkspaceDaemonClient: sdkMethods(WorkspaceDaemonClient.prototype),
    };
    const operationIds: string[] = [];
    for (const [name, operation] of openApiOperations(openApi)) {
      const operationId = operation.operationId;
      expect(operationId).toBeTruthy();
      if (operationId) {
        operationIds.push(operationId);
      }
      expect(operation).toHaveProperty('x-qwen-capability');
      const capability = operation['x-qwen-capability'];
      expect(
        capability === null || capabilities.has(capability as string),
      ).toBe(true);
      expect(SCOPES.has(operation['x-qwen-scope'] as string)).toBe(true);
      expect(operation['x-qwen-stability']).toBe('stable');
      expect(operation['x-qwen-sdk-method']).toBe(
        SDK_METHOD_BY_OPERATION[name],
      );
      const sdkMethod = operation['x-qwen-sdk-method'] ?? '';
      const dotIdx = sdkMethod.indexOf('.');
      const clientName = dotIdx > 0 ? sdkMethod.slice(0, dotIdx) : '';
      const methodName = dotIdx > 0 ? sdkMethod.slice(dotIdx + 1) : '';
      expect(
        clientName === 'DaemonClient' || clientName === 'WorkspaceDaemonClient',
      ).toBe(true);
      expect(
        methodsByClient[clientName as keyof typeof methodsByClient].has(
          methodName,
        ),
      ).toBe(true);
      const ownHeadings = protocol.filter((heading) =>
        heading.startsWith(`\`${name}\``),
      );
      expect(ownHeadings).toHaveLength(1);
      expect(operation.externalDocs?.url).toBe(
        `https://qwenlm.github.io/qwen-code-docs/en/developers/qwen-serve-protocol/#${slug(ownHeadings[0])}`,
      );
      const security = operation.security ?? [];
      expect(security.length).toBeGreaterThan(0);
      for (const requirement of security) {
        const names = Object.keys(requirement);
        expect(names.length).toBeGreaterThan(0);
        for (const name of names) {
          expect(schemes.has(name)).toBe(true);
        }
      }
      const successful = Object.entries(operation.responses ?? {}).filter(
        ([code]) => /^2\d\d$/.test(code),
      );
      expect(successful.length).toBeGreaterThan(0);
      for (const [code, response] of successful) {
        if (code === '204' || code === '205') {
          continue;
        }
        const mediaTypes = Object.keys(response.content ?? {});
        expect(mediaTypes.length).toBeGreaterThan(0);
        expect(mediaTypes.every((type) => CONTENT_TYPES.has(type))).toBe(true);
      }
    }
    expect(new Set(operationIds).size).toBe(operationIds.length);
    expect(
      Object.keys(
        openApi.paths?.['/session/{id}/events']?.get?.responses?.['200']
          ?.content ?? {},
      ),
    ).toEqual(['text/event-stream']);
    expect(
      Object.keys(
        openApi.paths?.['/session/{id}/export']?.get?.responses?.['200']
          ?.content ?? {},
      ).sort(),
    ).toEqual([
      'application/json',
      'application/jsonl',
      'text/html',
      'text/markdown',
    ]);
    const closeResponses =
      openApi.paths?.['/session/{id}']?.delete?.responses ?? {};
    expect(closeResponses['404']?.description).toContain('session_closing');
    expect(closeResponses['409']?.description).toContain('live_session_active');
    expect(closeResponses['409']?.description).not.toContain('session_closing');

    const schemas = openApi.components?.schemas ?? {};
    const metadataProperties = (
      schemas['SessionMetadataRequest'] as {
        properties?: Record<string, { pattern?: string }>;
      }
    ).properties;
    const displayNamePattern = metadataProperties?.['displayName']?.pattern;
    expect(displayNamePattern).toBeTruthy();
    expect(new RegExp(displayNamePattern as string).test('bad\nname')).toBe(
      false,
    );
    for (const schemaName of ['SessionPrInput', 'SessionPr', 'SessionIssue']) {
      const urlPattern = (
        schemas[schemaName] as {
          properties?: Record<string, { pattern?: string }>;
        }
      ).properties?.['url']?.pattern;
      expect(urlPattern).toBeTruthy();
      expect(
        new RegExp(urlPattern as string).test('https://example.com\n'),
      ).toBe(false);
    }

    const refs = new Set<string>();
    collectRefs(openApi, refs);
    expect([...refs].filter((ref) => !resolvesPointer(openApi, ref))).toEqual(
      [],
    );
  });

  it('keeps the published reference index in step with the OpenAPI document', () => {
    const openApi = JSON.parse(
      readFileSync(OPENAPI, 'utf8'),
    ) as OpenApiDocument;
    const operations = openApiOperations(openApi);
    const anchors = protocolAnchors();
    const reference = readFileSync(REFERENCE, 'utf8');
    expect(reference).toContain(
      `curated ${operations.size}-operation contract`,
    );
    expect(reference).toContain(`The ${operations.size} operations above`);
    const rows = reference.split('\n').filter((line) => /^\| \[`/.test(line));
    expect(rows.length).toBe(operations.size);
    const seen = new Set<string>();
    for (const row of rows) {
      const cells = row.split('|').map((cell) => cell.trim());
      const link = cells[1]?.match(
        /^\[`([^`]+)`\]\(\.\/qwen-serve-protocol\.md#([a-z0-9_-]+)\)$/,
      );
      expect(link).toBeTruthy();
      if (!link) {
        continue;
      }
      const operation = operations.get(link[1]);
      expect(operation).toBeTruthy();
      if (!operation) {
        continue;
      }
      seen.add(link[1]);
      expect(anchors.has(link[2])).toBe(true);
      expect(link[2]).toBe(
        operation.externalDocs?.url?.match(
          /qwen-serve-protocol\/#([a-z0-9_-]+)$/,
        )?.[1],
      );
      const capability = operation['x-qwen-capability'];
      expect(cells[2]).toBe(capability === null ? '—' : `\`${capability}\``);
      expect(cells[3]).toBe(`\`${operation['x-qwen-scope']}\``);
      expect(cells[4]).toBe(`\`${operation['x-qwen-sdk-method']}\``);
    }
    expect([...operations.keys()].filter((key) => !seen.has(key))).toEqual([]);
  });

  it('publishes the report request variants and validation limits', () => {
    const { components } = JSON.parse(
      readFileSync(OPENAPI, 'utf8'),
    ) as OpenApiDocument;
    const ajv = new Ajv2020({ strict: false, validateFormats: false });
    const compile = (name: string) =>
      ajv.compile({
        components,
        $ref: `#/components/schemas/${name}`,
      });
    const deleteRequest = compile('SessionReportDeleteRequest');
    for (const body of [{ expectedRevision: 0 }, { discard: true }])
      expect(deleteRequest(body)).toBe(true);
    for (const body of [
      {},
      { discard: false },
      { discard: true, expectedRevision: 3 },
    ])
      expect(deleteRequest(body)).toBe(false);

    const validateReport = compile('SessionReportDocument');
    const block = { id: 'text', type: 'text', title: 'Text', text: '' };
    const report = {
      schemaVersion: 1,
      id: 'report',
      title: 'Report',
      revision: 0,
      description: '',
      createdAt: '2026-12-01T00:00:00Z',
      updatedAt: '2026-12-01T00:00:00.123Z',
      blocks: [block],
    };
    expect(validateReport(report)).toBe(true);
    for (const changes of [
      { updatedAt: '2026-12-01T00:00:00.123456Z' },
      { updatedAt: '2026-12-01T01:00:00+01:00' },
      { blocks: Array(31).fill(block) },
      { blocks: [{ ...block, text: 'x'.repeat(4001) }] },
      { blocks: [{ ...block, other: true }] },
      { blocks: [{ ...block, type: 'unrecognized' }] },
    ])
      expect(validateReport({ ...report, ...changes })).toBe(false);
  });

  it('pins the grouped reference rows to registered capabilities and SDK methods', () => {
    // The grouped "Additional documented APIs" rows begin with an Area name
    // rather than a link, so the OpenAPI row check above never sees them.
    const capabilities = new Set(Object.keys(SERVE_CAPABILITY_REGISTRY));
    const client = new DaemonClient({ baseUrl: 'http://127.0.0.1' });
    const sdkMethodSets = {
      DaemonClient: new Set([
        ...sdkMethods(DaemonClient.prototype),
        ...Object.keys(client.sessionReport).map(
          (method) => `sessionReport.${method}`,
        ),
      ]),
      WorkspaceDaemonClient: sdkMethods(WorkspaceDaemonClient.prototype),
    };
    const lines = readFileSync(REFERENCE, 'utf8').split('\n');
    // Header-derived column indices make a column insert or reorder fail
    // loudly instead of silently emptying both assertion loops.
    const headerIndex = lines.findIndex((line) => /^\| Area\s*\|/.test(line));
    const headerCells = (lines[headerIndex] ?? '')
      .split('|')
      .map((cell) => cell.trim());
    const capabilityColumn = headerCells.indexOf('Capability and scope');
    const sdkColumn = headerCells.indexOf('TypeScript SDK');
    expect(
      capabilityColumn,
      'grouped table must have a "Capability and scope" column',
    ).toBeGreaterThanOrEqual(0);
    expect(
      sdkColumn,
      'grouped table must have a "TypeScript SDK" column',
    ).toBeGreaterThanOrEqual(0);
    // Rows come from the body of that one table rather than a document-wide
    // line shape, so a row the shape heuristic would skip is still checked
    // and another table's rows are never read at these columns.
    const rows: string[] = [];
    for (const line of lines.slice(headerIndex + 2)) {
      if (!line.startsWith('|')) {
        break;
      }
      rows.push(line);
    }
    expect(rows.length).toBeGreaterThan(0);
    // Deriving the qualifier alternation from sdkMethodSets keeps a third
    // client class from silently going un-asserted.
    const sdkToken = new RegExp(
      `\`(?:(${Object.keys(sdkMethodSets).join('|')})\\.)?([A-Za-z0-9_.]+)\``,
      'g',
    );
    const backtickSpans = /`[^`]*`/g;
    for (const row of rows) {
      const cells = row.split('|').map((cell) => cell.trim());
      const area = cells[1];
      expect(
        cells.length,
        `${area}: grouped row must have ${headerCells.length} columns`,
      ).toBe(headerCells.length);
      const capabilityCell = cells[capabilityColumn] ?? '';
      let capabilityMatched = 0;
      for (const match of capabilityCell.matchAll(/`([a-z][a-z0-9_]*)`/g)) {
        capabilityMatched += 1;
        expect(
          capabilities.has(match[1]),
          `${area}: \`${match[1]}\` is not a registered serve capability`,
        ).toBe(true);
      }
      expect(
        capabilityMatched,
        `${area}: row must name at least one backticked capability`,
      ).toBeGreaterThan(0);
      expect(
        capabilityMatched,
        `${area}: capability cell has backticked spans this test cannot read`,
      ).toBe([...capabilityCell.matchAll(backtickSpans)].length);
      // A bare method name continues the class the cell last qualified; one
      // cell can switch classes mid-way. A bare name that exists on more
      // than one client routes differently per client, so it must always be
      // qualified.
      let sdkClass: keyof typeof sdkMethodSets | undefined;
      const sdkCell = cells[sdkColumn] ?? '';
      // A conditional route without a typed SDK method is available via HTTP.
      if (sdkCell === 'Raw REST') continue;
      let sdkMatched = 0;
      for (const match of sdkCell.matchAll(sdkToken)) {
        const [, className, method] = match;
        if (className) {
          sdkClass = className as keyof typeof sdkMethodSets;
        } else {
          expect(
            sdkClass,
            `${area}: \`${method}\` must follow a class-qualified SDK method`,
          ).toBeDefined();
          const owners = Object.values(sdkMethodSets).filter((methods) =>
            methods.has(method),
          ).length;
          expect(
            owners,
            `${area}: \`${method}\` exists on more than one SDK client and must be qualified`,
          ).toBeLessThanOrEqual(1);
        }
        sdkMatched += 1;
        if (sdkClass) {
          expect(
            sdkMethodSets[sdkClass].has(method),
            `${area}: \`${method}\` is not an SDK method`,
          ).toBe(true);
        }
      }
      expect(
        sdkMatched,
        `${area}: row must name at least one backticked SDK method`,
      ).toBeGreaterThan(0);
      expect(
        sdkMatched,
        `${area}: SDK cell has backticked spans this test cannot read`,
      ).toBe([...sdkCell.matchAll(backtickSpans)].length);
    }
  });

  it('indexes every operation with a dedicated protocol section', () => {
    const headings = protocolHeadings();
    const operationPattern = /`((?:GET|POST|PATCH|PUT|DELETE) \/[^`]+)`/g;
    const expected = headings.flatMap((heading) =>
      [...heading.matchAll(operationPattern)].map((match) => match[1]),
    );
    const links = [
      ...readFileSync(REFERENCE, 'utf8').matchAll(
        /\[`((?:GET|POST|PATCH|PUT|DELETE) \/[^`]+)`\]\(\.\/qwen-serve-protocol\.md#([a-z0-9_-]+)\)/g,
      ),
    ];
    expect(links.map((link) => link[1]).sort()).toEqual(expected.sort());

    for (const link of links) {
      const ownHeadings = headings.filter((heading) =>
        [...heading.matchAll(operationPattern)].some(
          (match) => match[1] === link[1],
        ),
      );
      expect(ownHeadings).toHaveLength(1);
      expect(link[2]).toBe(slug(ownHeadings[0]));
    }
  });

  it('keeps the quickstart versioned and lifecycle-complete', () => {
    const quickstart = readFileSync(QUICKSTART, 'utf8');
    const sdkVersion = quickstart.match(
      /targets Qwen Code `v\d+\.\d+\.\d+` and\s+`@qwen-code\/sdk@(\d+\.\d+\.\d+)`/,
    )?.[1];
    expect(sdkVersion).toBeTruthy();
    expect(quickstart).toContain(`npm install @qwen-code/sdk@${sdkVersion}`);
    for (const method of [
      'loadSession',
      'resumeSession',
      'sessionStatus',
      'getSessionTranscriptPage',
    ]) {
      expect(quickstart).toContain(`client.${method}(`);
    }
  });

  it('links only to documentation files and protocol anchors that exist', () => {
    const guide = readFileSync(GUIDE, 'utf8');
    const targets = [
      ...guide.matchAll(/\]\((\.\.?\/[^)#\s]+\.md)(?:#([^)]*))?\)/g),
    ].map((match) => ({ file: match[1], fragment: match[2] }));
    expect(targets.length).toBeGreaterThan(0);
    expect(
      targets.filter(
        ({ file }) => !existsSync(path.resolve(path.dirname(GUIDE), file)),
      ),
    ).toEqual([]);
    expect(
      targets.filter(({ file, fragment }) => {
        const target = path.resolve(path.dirname(GUIDE), file);
        return (
          fragment !== undefined &&
          existsSync(target) &&
          !new Set(markdownHeadings(target).map(slug)).has(fragment)
        );
      }),
    ).toEqual([]);

    const repoLinks = [
      ...guide.matchAll(
        /\]\((https:\/\/github\.com\/QwenLM\/qwen-code\/(?:blob|tree)\/main\/[^#)\s]+)(?:#[^)]*)?\)/g,
      ),
    ].map((match) => match[1].replace(/^.*\/main\//, ''));
    expect(repoLinks.length).toBeGreaterThan(0);
    expect(
      repoLinks.filter((target) => !existsSync(path.join(REPO_ROOT, target))),
    ).toEqual([]);
  });

  it('points every guide flow command at the published server', () => {
    const guide = readFileSync(GUIDE, 'utf8');
    const minimalFlow = guide.match(/## Minimal flow\n([\s\S]*?)\n## /)?.[1];
    expect(minimalFlow).toBeTruthy();
    const flowCommands = [
      ...(minimalFlow ?? '').matchAll(/```bash\n([\s\S]*?)```/g),
    ]
      .map((match) => match[1])
      .filter((block) => /\bcurl\s+-/.test(block));
    expect(flowCommands).toHaveLength(5);
    expect(
      flowCommands.filter((command) => !command.includes('$DAEMON_URL/')),
    ).toEqual([]);
    const openApi = JSON.parse(
      readFileSync(OPENAPI, 'utf8'),
    ) as OpenApiDocument;
    const published = new URL(openApi.servers?.[0]?.url ?? '').host;
    const hosts = [...guide.matchAll(/```bash\n([\s\S]*?)```/g)].flatMap(
      (fence) =>
        [...fence[1].matchAll(/https?:\/\/([^/\s'"]+)/g)].map(
          (match) => match[1],
        ),
    );
    expect(hosts.length).toBeGreaterThan(0);
    expect([...new Set(hosts)].filter((host) => host !== published)).toEqual(
      [],
    );
    const origins = new Set(
      [...guide.matchAll(/http:\/\/[^/\s"')`\],;]+/g)].map((match) =>
        match[0].replace(/\.$/, ''),
      ),
    );
    expect(
      [...origins].filter((origin) => origin !== openApi.servers?.[0]?.url),
    ).toEqual([]);
  });

  it('documents exactly the environment variables the MCP bridge reads', () => {
    const bridgeBin = readFileSync(
      path.join(
        REPO_ROOT,
        'packages/sdk-typescript/src/daemon-mcp/serve-bridge/bin.ts',
      ),
      'utf8',
    );
    const bridgeVars = [
      ...new Set(
        [...bridgeBin.matchAll(/process\.env\['([A-Z0-9_]+)'\]/g)].map(
          (match) => match[1],
        ),
      ),
    ];
    expect(bridgeVars.length).toBeGreaterThan(0);

    const guide = readFileSync(GUIDE, 'utf8');
    expect(bridgeVars.filter((name) => !guide.includes(`\`${name}\``))).toEqual(
      [],
    );

    // The copy-pasteable env block must not name a variable the bridge never
    // reads.
    const mcpSection = guide.slice(
      guide.indexOf('### Drive the daemon through MCP'),
      guide.indexOf('### Embed the Web Shell'),
    );
    const documentedVars = [
      ...(mcpSection.match(/```json\n([\s\S]*?)```/)?.[1] ?? '').matchAll(
        /"([A-Z0-9_]+)":/g,
      ),
    ].map((match) => match[1]);
    expect(documentedVars.length).toBeGreaterThan(0);
    expect(documentedVars.filter((name) => !bridgeVars.includes(name))).toEqual(
      [],
    );
  });

  it('gives every supported operation a dedicated protocol heading', () => {
    const headings = new Set(
      protocolHeadings().flatMap((heading) => {
        const match = /^`(GET|POST|PATCH|PUT|DELETE) ([^`]+)`/.exec(heading);
        return match ? [`${match[1]} ${match[2]}`] : [];
      }),
    );
    expect(GUIDE_OPERATIONS.filter((entry) => !headings.has(entry))).toEqual(
      [],
    );
  });

  it('publishes startup request and acknowledgment schemas without opening unknown properties', () => {
    const api = JSON.parse(readFileSync(OPENAPI, 'utf8')) as OpenApiDocument;
    const schemas = api.components?.schemas ?? {};
    for (const name of [
      'CreateSessionRequest',
      'CreateStandaloneSessionRequest',
    ]) {
      expect(schemas[name]).toMatchObject({
        additionalProperties: false,
        properties: {
          startupConfig: { $ref: '#/components/schemas/SessionStartupConfig' },
        },
      });
    }
    expect(schemas['SessionStartupConfig']).toMatchObject({
      required: ['modelServiceId'],
      additionalProperties: false,
      properties: {
        modelServiceId: { maxLength: 256 },
        reasoningEffort: {
          enum: ['none', 'default', ...REASONING_EFFORT_TIERS],
        },
      },
    });
    // The published enum must cover every approval mode the standalone
    // route's parseApprovalMode accepts — a narrower list certifies a
    // request set the daemon implements but generated clients refuse.
    const standalone = schemas['CreateStandaloneSessionRequest'] as {
      properties?: Record<string, { enum?: string[] }>;
    };
    expect(standalone.properties?.['approvalMode']?.enum).toEqual([
      ...APPROVAL_MODES,
    ]);
    expect(schemas['Session']).toMatchObject({
      properties: {
        startupConfigApplied: {
          $ref: '#/components/schemas/SessionStartupConfigApplied',
        },
      },
    });
    expect(api.paths?.['/session']?.post?.responses).toHaveProperty('422');
    for (const filename of [PROTOCOL, REFERENCE, GUIDE]) {
      expect(readFileSync(filename, 'utf8')).toContain(
        'session_startup_config',
      );
    }
  });

  it('publishes the resume request schema without the load-only fields', () => {
    const openApi = JSON.parse(
      readFileSync(OPENAPI, 'utf8'),
    ) as OpenApiDocument;
    const requestFields = (
      operation: OpenApiOperation | undefined,
    ): string[] => {
      const ref = (
        operation?.requestBody as
          | { content?: Record<string, { schema?: { $ref?: string } }> }
          | undefined
      )?.content?.['application/json']?.schema?.$ref;
      expect(ref).toBeTruthy();
      const schema = resolveRef(openApi, ref as string);
      return Object.keys(
        (schema['properties'] ?? {}) as Record<string, unknown>,
      ).sort();
    };
    // Field lists come from the runtime-owned definition, not a second
    // hardcoded literal, so the published schema cannot drift from what the
    // handler parses.
    expect(
      requestFields(openApi.paths?.['/session/{id}/resume']?.post),
    ).toEqual(RESTORE_RESUME_REQUEST_FIELDS);
    const loadPost = openApi.paths?.['/session/{id}/load']?.post;
    expect(requestFields(loadPost)).toEqual(RESTORE_LOAD_REQUEST_FIELDS);
    const loadSchema = resolveRef(
      openApi,
      (
        loadPost?.requestBody as
          | { content?: Record<string, { schema?: { $ref?: string } }> }
          | undefined
      )?.content?.['application/json']?.schema?.$ref as string,
    ) as { properties?: Record<string, { maximum?: number }> };
    const schemas = openApi.components?.schemas ?? {};
    for (const [schemaName, field] of [
      ['RestoreSessionRequest', 'compactedReplayMode'],
      ['PromptRequest', 'eventDetailMode'],
    ]) {
      expect(schemas[schemaName!]).toMatchObject({
        properties: {
          [field!]: {
            type: 'string',
            enum: ['full', 'summary'],
            default: 'full',
          },
        },
      });
    }
    expect(
      openApi.paths?.['/session/{id}/transcript']?.get?.parameters,
    ).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          in: 'query',
          name: 'compactedReplayMode',
          schema: {
            type: 'string',
            enum: ['full', 'summary'],
            default: 'full',
          },
        }),
      ]),
    );
    expect(loadSchema.properties?.['historyPageSize']?.maximum).toBe(
      SESSION_TRANSCRIPT_MAX_LIMIT,
    );
    const transcriptLimit = (
      openApi.paths?.['/session/{id}/transcript']?.get?.parameters ?? []
    ).find(
      (parameter) => parameter.in === 'query' && parameter.name === 'limit',
    );
    expect(transcriptLimit?.schema?.maximum).toBe(SESSION_TRANSCRIPT_MAX_LIMIT);
  });

  it('publishes the runtime-owned batch bounds in the protocol prose', () => {
    const protocol = readFileSync(PROTOCOL, 'utf8');
    expect(protocol).toContain(
      `1–${MAX_SESSION_LIVE_STATE_BATCH_WORKSPACES} explicitly selected registered workspaces`,
    );
    expect(protocol).toContain(`more than ${MAX_BATCH_WORKSPACES} selectors`);
    expect(protocol).toContain(
      `more than ${MAX_SESSION_LIVE_STATE_BATCH_WORKSPACES} selectors`,
    );
    expect(protocol).toContain(
      `1–${MAX_CATALOG_BATCH_WORKSPACES} \`{ workspace, cursor?, etag? }\` entries`,
    );
    expect(protocol).toContain(
      `more than ${MAX_CATALOG_BATCH_WORKSPACES} entries`,
    );
    expect(protocol).toContain(`longer than ${MAX_SELECTOR_CHARS} characters`);
    expect(protocol).toContain(`exceeding ${MAX_MEMBER_BYTES / 1024} KiB`);
  });

  it('publishes the runtime-owned multiplex bounds in the protocol prose', () => {
    const protocol = readFileSync(PROTOCOL, 'utf8');
    expect(protocol).toContain(SUBSCRIPTION_ID_RE.source);
    expect(protocol).toContain(`over-long (\`> ${MAX_SELECTOR_CHARS}\` chars)`);
    expect(protocol).toContain(
      `per stream at \`${MAX_SUBSCRIPTIONS_PER_MUX_STREAM}\``,
    );
    expect(protocol).toContain(
      `${DEFAULT_HEARTBEAT_INTERVAL_MS / 1000} s \`: heartbeat\``,
    );
    expect(protocol).toContain(
      `${WRITER_IDLE_FORCE_CLOSE_GRACE_MS / 1000} s forced-close backstop`,
    );
  });

  it('documents when future subscriptions can retry multiplexing', () => {
    const design = path.join(
      REPO_ROOT,
      'docs/design/2026-12-10-web-shell-split-view-sse-multiplex',
    );
    expect(readFileSync(`${design}.md`, 'utf8')).toContain(
      'A successful legacy handshake re-arms the mux probe',
    );
    expect(readFileSync(`${design}.zh-CN.md`, 'utf8')).toContain(
      '单会话 SSE 握手成功后，在通知 ready 回调前允许后续订阅重新探测多路复用',
    );
  });

  it('documents the live retry status surface across the prose docs', () => {
    const protocol = readFileSync(PROTOCOL, 'utf8');
    const reference = readFileSync(REFERENCE, 'utf8');
    const guide = readFileSync(GUIDE, 'utf8');
    for (const field of [
      'retry_status',
      'retryStatus',
      'retryAt',
      'maxRetries',
      'errorMessage',
    ]) {
      expect(protocol, `protocol should document ${field}`).toContain(field);
    }
    for (const [name, doc] of [
      ['reference', reference],
      ['guide', guide],
    ] as const) {
      expect(doc, `${name} should document retry_status`).toContain(
        'retry_status',
      );
      expect(doc, `${name} should document retryStatus`).toContain(
        'retryStatus',
      );
    }
  });

  it('still sees the bulk of the route surface', () => {
    expect(registered.size).toBeGreaterThan(100);
  });
});
