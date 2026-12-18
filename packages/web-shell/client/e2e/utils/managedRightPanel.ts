import type { Page } from '@playwright/test';
import type { JavaAgentSession } from '../../components/managed/java-managed-agent-client';

export const RP_SESSION_1 = 'managed-rp-session-1';
export const RP_SESSION_2 = 'managed-rp-session-2';

const HELLO = new TextEncoder().encode('hello');
const WORLD = new TextEncoder().encode('world!!');

function summary(sessionId: string, title: string): JavaAgentSession {
  return {
    sessionId,
    title,
    agentId: 'qwen-code',
    status: 'active',
    createdAt: 1,
    updatedAt: 1,
    lastSequence: 0,
    capabilities: {
      actions: false,
      artifacts: true,
      tasks: true,
      workspaceTurns: false,
      inputAttachments: false,
    },
  } as JavaAgentSession;
}

function artifactFor(sessionId: string) {
  const first = sessionId === RP_SESSION_1;
  const revision = (first ? 'a' : 'b').repeat(64);
  return {
    object: 'agent.artifact',
    id: first ? 'artifact-1' : 'artifact-2',
    session_id: sessionId,
    result_id: 'result-1',
    revision,
    stream_role: 'stdout',
    byte_length: first ? HELLO.length : WORLD.length,
    sha256: revision,
    media_type: 'text/plain',
    availability: 'available',
    created_at: 1,
  };
}

export async function mockManagedRightPanelRoutes(page: Page) {
  const summaries = [
    summary(RP_SESSION_1, 'First conversation'),
    summary(RP_SESSION_2, 'Second conversation'),
  ];
  await page.route('**/api/agent/web-shell/v1/**', async (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    const body = request.postDataJSON();
    if (path.endsWith('/runtime-nodes/query'))
      return route.fulfill({ json: { supported: false, data: [] } });
    if (path.endsWith('/user-messages/query'))
      return route.fulfill({ json: { paused: false, messages: [] } });
    if (path.endsWith('/workspace-extensions/query'))
      return route.fulfill({ json: { supported: false, extensions: [] } });
    if (path.endsWith('/workspaces/worktrees/options'))
      return route.fulfill({ json: { supported: false } });
    if (path.endsWith('/session-skills/query'))
      return route.fulfill({ json: { skills: [] } });
    if (path.endsWith('/sessions/query'))
      return route.fulfill({ json: { data: summaries, hasMore: false } });
    if (path.endsWith('/sessions/get')) {
      const found = summaries.find((s) => s.sessionId === body.sessionId);
      return route.fulfill({ json: found ?? summaries[0] });
    }
    if (path.endsWith('/workspaces/query'))
      return route.fulfill({ json: { data: [], hasMore: false } });
    if (path.endsWith('/transcript/query'))
      return route.fulfill({
        json: {
          items: [],
          events: [],
          coveredSequence: 0,
          lastSequence: 0,
          hasMore: false,
        },
      });
    if (path.endsWith('/events/stream'))
      return route.fulfill({ contentType: 'text/event-stream', body: '' });
    if (path.endsWith('/artifacts/query')) {
      const artifact = artifactFor(body.sessionId);
      return route.fulfill({
        json: {
          data: [{ artifact, access: { can_read_content: true } }],
          hasMore: false,
          nextCursor: null,
        },
      });
    }
    if (path.endsWith('/artifacts/get')) {
      const artifact = artifactFor(body.sessionId);
      return route.fulfill({
        json: { artifact, access: { can_read_content: true } },
      });
    }
    if (path.endsWith('/tool-results/get')) {
      const artifact = artifactFor(body.sessionId);
      return route.fulfill({
        json: {
          result: {
            id: 'result-1',
            session_id: body.sessionId,
            turn_id: 'turn-1',
            item_id: body.itemId,
            projection_revision: 1,
            execution_status: 'success',
            capture_status: 'complete',
            delivery_status: 'committed',
            capture_scope: 'process_pipes',
            upstream_truncated: false,
            artifacts: [artifact],
          },
          access: { can_read_content: true },
        },
      });
    }
    if (path.endsWith('/tasks/query'))
      return route.fulfill({ json: { data: [], hasMore: false } });
    if (path.endsWith('/tasks/get'))
      return route.fulfill({ status: 404, json: { error: 'task not found' } });
    if (path.endsWith('/deliverables/query'))
      return route.fulfill({
        json: { data: [], nextCursor: null, hasMore: false },
      });
    return route.fulfill({
      status: 500,
      json: { error: `Unexpected request: ${path}` },
    });
  });
  await page.route(
    /\/v1\/agents\/sessions\/[^/]+\/artifacts\/[^/]+\/content/,
    async (route) => {
      const request = route.request();
      const url = new URL(request.url());
      const sessionId = decodeURIComponent(
        url.pathname.split('/sessions/')[1]!.split('/')[0]!,
      );
      const bytes = sessionId === RP_SESSION_1 ? HELLO : WORLD;
      const etag = `"${(sessionId === RP_SESSION_1 ? 'a' : 'b').repeat(64)}"`;
      const range = request.headers()['range'];
      if (range) {
        const match = /bytes=(\d+)-(\d+)/.exec(range);
        const start = Number(match?.[1] ?? 0);
        const end = Math.min(
          Number(match?.[2] ?? bytes.length - 1),
          bytes.length - 1,
        );
        return route.fulfill({
          status: 206,
          headers: {
            'content-range': `bytes ${start}-${end}/${bytes.length}`,
            'content-type': 'application/octet-stream',
            etag,
          },
          body: Buffer.from(bytes.slice(start, end + 1)),
        });
      }
      return route.fulfill({
        status: 200,
        headers: {
          'content-length': String(bytes.length),
          'content-type': 'application/octet-stream',
          etag,
        },
        body: Buffer.from(bytes),
      });
    },
  );
}

export async function openManagedSession(page: Page, sessionId: string) {
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.goto(`/e2e/fixtures/managed-usability.html?session=${sessionId}`);
  // Touch emulation renders the plain-textarea composer, desktop renders
  // CodeMirror; both carry the editor attribute.
  await page
    .locator('[data-web-shell-composer-editor]')
    .first()
    .waitFor({ state: 'visible' });
  return errors;
}
