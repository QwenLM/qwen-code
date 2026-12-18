// Local contract-faithful Managed API server for real-environment E2E.
// Real HTTP + real SSE (keep-alive, timed pushes), no Playwright route mocks.
import http from 'node:http';

const BASE = 1789877511051;
const state = {
  expired: false,
  retracted: false,
  connections: 0,
  sseQueues: [],
  timers: [],
};

function broadcastPush(frame) {
  for (const q of state.sseQueues) q.push(frame);
}

function item(itemId, role, text, sequence, offset) {
  const createdAt = BASE + offset;
  return {
    itemId,
    sessionId: 's1',
    turnId: 't1',
    type: 'message',
    role,
    status: 'completed',
    content: [
      {
        partId: `${itemId}-part`,
        type: role === 'user' ? 'input_text' : 'output_text',
        text,
        firstSequence: sequence,
        lastSequence: sequence,
      },
    ],
    attributes: {},
    firstSequence: sequence,
    lastSequence: sequence,
    createdAt,
    updatedAt: createdAt,
  };
}

function toolEvent(sequence, status, offset, callId, toolName, title) {
  return {
    schemaVersion: 1,
    projectionVersion: 1,
    sequence,
    eventId: `ev-${sequence}`,
    sessionId: 's1',
    turnId: 't1',
    itemId: `tool-${callId}`,
    type: 'item.tool_call.updated',
    createdAt: BASE + offset,
    data: { status, toolCallId: callId, toolName, title },
    terminal: false,
  };
}

function transcriptPage() {
  const items = [
    item('u1', 'user', 'Read note.txt and tell me what it says.', 1, 1000),
    item('m1', 'assistant', "I'll read the note.", 2, 1500),
    item('m2', 'assistant', 'The note says hello.', 5, 5200),
    {
      itemId: 'm-title',
      sessionId: 's1',
      turnId: 't1',
      type: 'tool_call',
      role: 'assistant',
      status: 'completed',
      content: [],
      attributes: {
        toolCallId: 'call-title',
        title: 'Read spec.md',
        status: 'completed',
      },
      firstSequence: 4,
      lastSequence: 4,
      createdAt: BASE + 5600,
      updatedAt: BASE + 6377,
    },
    {
      itemId: 'm-title-unmeasured',
      sessionId: 's1',
      turnId: 't1',
      type: 'tool_call',
      role: 'assistant',
      status: 'completed',
      content: [],
      attributes: {
        toolCallId: 'call-title-unmeasured',
        title: 'Open draft.md',
        status: 'completed',
      },
      firstSequence: 4,
      lastSequence: 4,
      createdAt: BASE + 6600,
      updatedAt: BASE + 6600,
    },
  ];
  const events = [
    toolEvent(3, 'in_progress', 2000, 'call-1', 'read_file', 'Read note.txt'),
    toolEvent(4, 'completed', 5000, 'call-1', 'read_file', 'Read note.txt'),
  ];
  if (state.retracted) {
    // Reconciliation retracted m2 and replaced it with a corrected item.
    items.splice(
      2,
      1,
      item('m3', 'assistant', 'The note says hello world.', 6, 5600),
    );
  }
  if (state.settled2) {
    // Settlement materializes the live tool into the transcript.
    events.push(
      toolEvent(7, 'in_progress', 6000, 'call-2', 'glob', 'Glob files'),
      toolEvent(8, 'completed', 7500, 'call-2', 'glob', 'Glob files'),
    );
  }
  return {
    items,
    events,
    coveredSequence: state.settled2 ? 8 : state.retracted ? 6 : 5,
    hasMore: false,
  };
}

function invocation(callId, toolName, durationMs) {
  return {
    invocationId: `inv-${callId}`,
    assistantMessageId: 'msg-1',
    ordinal: 0,
    toolName,
    functionCallId: callId,
    providerCallId: null,
    executionCallId: `exec-${callId}`,
    taskId: null,
    toolKind: 'builtin',
    serverId: null,
    admission: 'allowed',
    execution: 'success',
    delivery: 'complete',
    capture: 'complete',
    file: null,
    skill: null,
    requestSequence: '3',
    requestedAt: BASE + 1900,
    measurements: {
      sourceSequence: '4',
      availability: 'available',
      executionDurationMs: durationMs,
      file: null,
    },
  };
}

function activityPage() {
  const items = [
    invocation('call-1', 'read_file', '3000'),
    invocation('call-title', 'read_file', '777'),
  ];
  if (state.settled2) items.push(invocation('call-2', 'glob', '1500'));
  return {
    schemaVersion: 1,
    sessionId: 's1',
    scope: 'self',
    readRevision: '7',
    coverageStartSequence: '1',
    coveredThroughSequence: '10',
    startedAt: BASE + 500,
    availability: 'available',
    coverageReasons: [],
    kind: 'tools',
    items,
    hasMore: false,
    nextCursor: null,
  };
}

// The provider fetches with credentials:'include'; credentialed CORS requires
// echoing the Origin and Allow-Credentials, not a wildcard.
function corsHeaders(req) {
  // Credentialed CORS treats '*' literally: echo the preflight's requested
  // headers/methods instead of wildcards.
  return {
    'Access-Control-Allow-Origin': req.headers.origin ?? '*',
    'Access-Control-Allow-Credentials': 'true',
    'Access-Control-Allow-Headers':
      req.headers['access-control-request-headers'] ??
      'Content-Type, X-Qwen-Tenant-Id, Authorization',
    'Access-Control-Allow-Methods':
      req.headers['access-control-request-method'] ?? 'GET, POST, OPTIONS',
  };
}

const SSE_HEADERS = {
  'Content-Type': 'text/event-stream',
  'Cache-Control': 'no-cache',
  Connection: 'keep-alive',
};

function sseFrame(res, seq, payload) {
  res.write(`id: ${seq}\ndata: ${JSON.stringify(payload)}\n\n`);
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://x');
  const path = url.pathname;
  const cors = corsHeaders(req);
  if (req.method === 'OPTIONS') {
    res.writeHead(204, cors);
    res.end();
    return;
  }
  const json = (code, body) => {
    res.writeHead(code, { 'Content-Type': 'application/json', ...cors });
    res.end(JSON.stringify(body));
  };
  if (path === '/__control') {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      const cmd = JSON.parse(body || '{}');
      if (cmd.action === 'expire') state.expired = true;
      if (cmd.action === 'unexpire') state.expired = false;
      if (cmd.action === 'retract') state.retracted = true;
      if (cmd.action === 'settle2') state.settled2 = true;
      if (cmd.action === 'reset') {
        for (const timer of state.timers) clearTimeout(timer);
        state.timers = [];
        state.expired = false;
        state.retracted = false;
        state.settled2 = false;
        state.timelineStarted = false;
        state.connections = 0;
      }
      if (cmd.action === 'push') broadcastPush(cmd.frame);
      if (cmd.action === 'stats') json(200, { connections: state.connections });
      else json(200, { ok: true });
    });
    return;
  }
  if (path.endsWith('/events/stream')) {
    state.connections += 1;
    if (!state.timelineStarted) {
      state.timelineStarted = true;
      startTimeline();
    }
    res.writeHead(200, { ...SSE_HEADERS, ...cors });
    res.write(': open\n\n');
    const keep = setInterval(() => res.write(': hb\n\n'), 1000);
    // Per-connection queue: a pushed frame reaches every open stream.
    const queue = [];
    state.sseQueues.push(queue);
    const drain = setInterval(() => {
      while (queue.length) {
        const f = queue.shift();
        sseFrame(res, f.sequence, f);
      }
    }, 100);
    req.on('close', () => {
      clearInterval(keep);
      clearInterval(drain);
      state.sseQueues = state.sseQueues.filter((q) => q !== queue);
    });
    return;
  }
  let body = '';
  req.on('data', (c) => (body += c));
  req.on('end', () => {
    if (path.endsWith('/transcript/query')) {
      if (state.expired) {
        // The java client reads the code from the nested error object.
        json(409, {
          error: {
            code: 'message_projection_changed',
            message: 'projection changed',
          },
        });
        return;
      }
      json(200, transcriptPage());
      return;
    }
    if (path.endsWith('/session-activity/query')) {
      json(200, activityPage());
      return;
    }
    if (path.endsWith('/sessions/get') || path.endsWith('/sessions/query')) {
      const summary = {
        sessionId: 's1',
        agentId: 'agent-a',
        title: 'Real env session',
        status: 'closed',
        createdAt: BASE,
        updatedAt: BASE,
        lastSequence: 6,
        capabilities: {
          canSend: false,
          canCancel: false,
          tasks: false,
          actions: false,
          artifacts: true,
          diagnostics: true,
          workspaceTurns: false,
        },
      };
      json(
        200,
        path.endsWith('/sessions/query')
          ? { data: [summary], hasMore: false }
          : summary,
      );
      return;
    }
    if (path.endsWith('/user-messages/query')) {
      json(200, { paused: false, messages: [] });
      return;
    }
    if (path.endsWith('/workspaces/query')) {
      json(200, { data: [], hasMore: false });
      return;
    }
    if (path.endsWith('/runtime-nodes/query')) {
      json(200, { supported: false, data: [] });
      return;
    }
    if (path.endsWith('/workspace-extensions/query')) {
      json(200, { supported: false, extensions: [] });
      return;
    }
    if (path.endsWith('/session-skills/query')) {
      json(200, { skills: [] });
      return;
    }
    if (path.endsWith('/session-stats/query')) {
      json(200, {
        schemaVersion: 1,
        sessionId: 's1',
        readRevision: null,
        availability: 'not_recorded',
        coverageReasons: [],
        sourceSequence: null,
        statistics: null,
      });
      return;
    }
    if (path.endsWith('/session-model-attempts/query')) {
      json(200, {
        schemaVersion: 1,
        sessionId: 's1',
        scope: 'self',
        readRevision: null,
        coveredThroughSequence: null,
        availability: 'not_recorded',
        coverageReasons: ['not_recorded'],
        items: [],
        hasMore: false,
        nextCursor: null,
      });
      return;
    }
    if (path.endsWith('/deliverables/query')) {
      json(200, { data: [], nextCursor: null, hasMore: false });
      return;
    }
    json(500, { error: `unexpected ${path}` });
  });
});

function startTimeline() {
  // Scripted live timeline: running tool at +1.5s, settlement at +4s.
  state.timers.push(
    setTimeout(() => {
      broadcastPush({
        schemaVersion: 1,
        projectionVersion: 1,
        sequence: 7,
        eventId: 'ev-7',
        sessionId: 's1',
        turnId: 't1',
        itemId: 'tool-call-2',
        type: 'item.tool_call.updated',
        createdAt: BASE + 6000,
        data: {
          status: 'in_progress',
          toolCallId: 'call-2',
          toolName: 'glob',
          title: 'Glob files',
        },
        terminal: false,
      });
    }, 1500),
  );
  state.timers.push(
    setTimeout(() => {
      state.settled2 = true;
      broadcastPush({
        schemaVersion: 1,
        projectionVersion: 1,
        sequence: 8,
        eventId: 'ev-8',
        sessionId: 's1',
        turnId: 't1',
        itemId: 'tool-call-2',
        type: 'item.tool_call.updated',
        createdAt: BASE + 7500,
        data: {
          status: 'completed',
          toolCallId: 'call-2',
          toolName: 'glob',
          title: 'Glob files',
        },
        terminal: false,
      });
      broadcastPush({
        schemaVersion: 1,
        projectionVersion: 1,
        sequence: 9,
        eventId: 'ev-9',
        sessionId: 's1',
        turnId: 't1',
        type: 'turn.completed',
        createdAt: BASE + 7600,
        data: {},
        terminal: true,
      });
    }, 4000),
  );
  // Foreign-session frame at +6s: must never render.
  state.timers.push(
    setTimeout(() => {
      broadcastPush({
        schemaVersion: 1,
        projectionVersion: 1,
        sequence: 10,
        eventId: 'ev-10',
        sessionId: 'other-session',
        turnId: 'tx',
        itemId: 'tool-x',
        type: 'item.tool_call.updated',
        createdAt: BASE + 9000,
        data: {
          status: 'in_progress',
          toolCallId: 'call-x',
          toolName: 'leaktool',
          title: 'Leak',
        },
        terminal: false,
      });
    }, 6000),
  );
}

server.listen(5194, '127.0.0.1', () => {
  console.log('real-managed-server on 5194');
});
