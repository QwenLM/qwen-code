import http from 'node:http';
import type { AddressInfo } from 'node:net';

/**
 * Real loopback HTTP backend serving the Managed web-shell contract used by
 * the context-usage slice. Real sockets + real routes (no browser route
 * intercept), so the adapter is exercised against genuine HTTP responses.
 */
export interface RealManagedBackend {
  origin: string;
  sessionId: string;
  close: () => Promise<void>;
  contextReads: () => number;
}

const SESSION = 'real-s5-session';

function contextUsage(sessionId: string) {
  return {
    schemaVersion: 1,
    sessionId,
    readRevision: '7',
    availability: 'available',
    coverageReasons: [],
    sourceSequence: '9',
    stale: false,
    staleReasons: [],
    estimated: true,
    context: {
      version: 1,
      attemptId: 'attempt-1',
      turnId: 'turn-1',
      model: 'real-model',
      observedAt: 1_700_000_000_000,
      inputTokens: 60_000,
      cachedTokens: 12_000,
      contextWindowSize: 200_000,
      breakdown: {
        systemPrompt: 100,
        builtinTools: 20,
        mcpTools: 10,
        instructionFiles: 30,
        memoryFiles: 5,
        skills: 5,
        startupContext: 0,
        messages: 200,
      },
      thresholds: { warn: 0.7, auto: 0.85, hard: 0.95 },
      details: [
        { category: 'builtinTools', name: 'read_file', tokens: 20 },
        { category: 'memoryFiles', name: 'QWEN.md', tokens: 5 },
      ],
      attributionComplete: true,
      detailsTruncated: false,
    },
  };
}

function summary(sessionId: string) {
  return {
    sessionId,
    title: 'Real route conversation',
    agentId: 'qwen-code',
    status: 'active',
    createdAt: 1,
    updatedAt: 1,
    lastSequence: 1,
    modelContext: { inputTokens: 60_000, contextWindowSize: 200_000 },
    capabilities: {
      canSend: true,
      canCancel: false,
      actions: false,
      artifacts: false,
      tasks: false,
      workspaceTurns: false,
      inputAttachments: false,
      diagnostics: true,
    },
  };
}

export async function startRealManagedBackend(): Promise<RealManagedBackend> {
  let reads = 0;
  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://localhost');
    const allowOrigin = req.headers.origin ?? '*';
    const corsHeaders: Record<string, string> = {
      'Access-Control-Allow-Origin': allowOrigin,
      'Access-Control-Allow-Credentials': 'true',
      'Access-Control-Allow-Headers':
        req.headers['access-control-request-headers'] ?? '*',
      'Access-Control-Allow-Methods': 'POST, GET, OPTIONS',
      Vary: 'Origin',
    };
    const send = (body: unknown) => {
      res.writeHead(200, {
        'Content-Type': 'application/json',
        ...corsHeaders,
      });
      res.end(JSON.stringify(body));
    };
    if (req.method === 'OPTIONS') {
      res.writeHead(204, corsHeaders);
      res.end();
      return;
    }
    let raw = '';
    req.on('data', (chunk) => {
      raw += chunk;
    });
    req.on('end', () => {
      const body = raw ? JSON.parse(raw) : {};
      const pathname = url.pathname;
      const sessionId = body.sessionId ?? SESSION;
      if (pathname.endsWith('/runtime-nodes/query'))
        return send({ supported: false, data: [] });
      if (pathname.endsWith('/user-messages/query'))
        return send({ paused: false, messages: [] });
      if (pathname.endsWith('/workspace-extensions/query'))
        return send({ supported: false, extensions: [] });
      if (pathname.endsWith('/workspaces/worktrees/options'))
        return send({ supported: false });
      if (pathname.endsWith('/session-skills/query'))
        return send({ skills: [] });
      if (pathname.endsWith('/workspaces/query'))
        return send({ data: [], hasMore: false });
      if (pathname.endsWith('/sessions/query'))
        return send({ data: [summary(sessionId)], hasMore: false });
      if (pathname.endsWith('/sessions/get')) return send(summary(sessionId));
      if (pathname.endsWith('/transcript/query'))
        return send({
          items: [],
          events: [],
          coveredSequence: 0,
          lastSequence: 0,
          hasMore: false,
        });
      if (pathname.endsWith('/events/stream')) {
        res.writeHead(200, {
          'Content-Type': 'text/event-stream',
          ...corsHeaders,
        });
        res.end();
        return;
      }
      if (pathname.endsWith('/session-context-usage/query')) {
        reads++;
        return send(contextUsage(sessionId));
      }
      return send({});
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  return {
    origin: `http://127.0.0.1:${port}`,
    sessionId: SESSION,
    contextReads: () => reads,
    close: () =>
      new Promise<void>((resolve, reject) =>
        server.close((err) => (err ? reject(err) : resolve())),
      ),
  };
}
