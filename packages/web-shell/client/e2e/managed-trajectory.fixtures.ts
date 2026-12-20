import type { Page } from '@playwright/test';
import type { components } from '../components/managed/generated/managed-agent-api';

type Schemas = components['schemas'];
type ToolsPage = Schemas['ManagedActivityToolsPage'];
type Invocation = Schemas['ManagedActivityInvocation'];

// A plausible epoch base so the clock-time axis renders real dates; the
// projections only read relative offsets.
const BASE = 1789877511051;

function item(
  itemId: string,
  role: 'user' | 'assistant',
  text: string,
  sequence: number,
  offset: number,
): Schemas['WebShellItem'] {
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

function toolEvent(
  sequence: number,
  status: 'in_progress' | 'completed',
  offset: number,
): Schemas['WebShellEvent'] {
  return {
    schemaVersion: 1,
    projectionVersion: 1,
    sequence,
    eventId: `ev-${sequence}`,
    sessionId: 's1',
    turnId: 't1',
    itemId: 'tool-1',
    type: 'item.tool_call.updated',
    createdAt: BASE + offset,
    data: {
      status,
      toolCallId: 'call-1',
      toolName: 'read_file',
      title: 'Read note.txt',
    },
    terminal: false,
  };
}

export const TRAJECTORY_TRANSCRIPT = {
  items: [
    item('u1', 'user', 'Read note.txt and tell me what it says.', 1, 1000),
    item('m1', 'assistant', "I'll read the note.", 2, 1500),
    item('m2', 'assistant', 'The note says hello.', 5, 5200),
  ],
  events: [toolEvent(3, 'in_progress', 2000), toolEvent(4, 'completed', 5000)],
  coveredSequence: 5,
  hasMore: false,
};

const STATS_MODEL_KEY = 'managed-trajectory-model';

function statsBucket(requestsTotal: number) {
  const empty = requestsTotal === 0;
  return {
    requests: {
      total: requestsTotal,
      success: requestsTotal,
      error: 0,
      cancelled: 0,
      interrupted: 0,
    },
    tokens: empty
      ? { prompt: 0, candidates: 0, total: 0, cached: 0, thoughts: 0 }
      : { prompt: 120, candidates: 30, total: 150, cached: 0, thoughts: 0 },
    usageKnown: empty
      ? { prompt: 0, candidates: 0, total: 0, cached: 0, thoughts: 0 }
      : { prompt: 1, candidates: 1, total: 1, cached: 0, thoughts: 0 },
    latencyMs: empty ? 0 : 700,
    timing: empty
      ? {
          ttftCount: 0,
          totalTtftMs: 0,
          generationCount: 0,
          totalGenerationMs: 0,
          throughputOutputTokens: 0,
        }
      : {
          ttftCount: 1,
          totalTtftMs: 200,
          generationCount: 1,
          totalGenerationMs: 500,
          throughputOutputTokens: 30,
        },
    failures: { http: 0, transport: 0, timeout: 0, other: 0 },
    backoffRetries: 0,
  };
}

const STATS_MAIN = statsBucket(1);
const STATS_EMPTY = statsBucket(0);

export const TRAJECTORY_STATS = {
  schemaVersion: 1,
  sessionId: 's1',
  availability: 'available',
  statistics: {
    version: 1,
    snapshotRevision: 1,
    observedAt: BASE + 5200,
    coverage: { gaps: [] },
    totals: STATS_MAIN,
    sources: {
      main: STATS_MAIN,
      hook: STATS_EMPTY,
      compression: STATS_EMPTY,
    },
    models: [
      {
        key: STATS_MODEL_KEY,
        name: 'qwen-test-model',
        nameTruncated: false,
        metrics: STATS_MAIN,
      },
    ],
    overflow: STATS_EMPTY,
    modelBreakdownOmitted: false,
    recent: [
      {
        executionId: 'req-1',
        source: 'main',
        modelKey: STATS_MODEL_KEY,
        at: BASE + 1800,
        outcome: 'success',
        durationMs: 700,
        ttftMs: 200,
        generationMs: 500,
        outputTokens: 30,
        failureKind: null,
        statusCode: null,
        backoffRetryOrdinal: 0,
      },
    ],
    samplesTruncated: false,
  },
};

function measuredInvocation(callId: string, toolName: string): Invocation {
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
      executionDurationMs: '3000',
      file: null,
    },
  };
}

export const TRAJECTORY_ACTIVITY: ToolsPage = {
  schemaVersion: 1,
  sessionId: 's1',
  scope: 'self',
  readRevision: '7',
  coverageStartSequence: '1',
  coveredThroughSequence: '5',
  startedAt: BASE + 500,
  availability: 'available',
  coverageReasons: [],
  kind: 'tools',
  items: [measuredInvocation('call-1', 'read_file')],
  hasMore: false,
  nextCursor: null,
};

export const TRAJECTORY_LIVE_FRAME = [
  'id: 7',
  `data: ${JSON.stringify({
    schemaVersion: 1,
    projectionVersion: 1,
    sequence: 7,
    eventId: 'ev-7',
    sessionId: 's1',
    turnId: 't1',
    itemId: 'tool-2',
    type: 'item.tool_call.updated',
    createdAt: BASE + 6000,
    data: {
      status: 'in_progress',
      toolCallId: 'call-2',
      toolName: 'glob',
      title: 'Glob files',
    },
    terminal: false,
  })}`,
  '',
  '',
].join('\n');

export async function routeManagedTrajectoryApi(page: Page) {
  const unexpected: string[] = [];
  await page.route('**/api/agent/web-shell/v1/**', async (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path.endsWith('/transcript/query'))
      return route.fulfill({ json: TRAJECTORY_TRANSCRIPT });
    if (path.endsWith('/session-activity/query'))
      return route.fulfill({ json: TRAJECTORY_ACTIVITY });
    if (path.endsWith('/session-turn-timings/query'))
      return route.fulfill({
        json: {
          schemaVersion: 1,
          sessionId: 's1',
          availability: 'not_recorded',
          items: [],
          hasMore: false,
          nextCursor: null,
        },
      });
    if (path.endsWith('/session-stats/query'))
      return route.fulfill({ json: TRAJECTORY_STATS });
    if (path.endsWith('/session-model-attempts/query'))
      return route.fulfill({
        json: {
          schemaVersion: 1,
          sessionId: 's1',
          scope: 'self',
          readRevision: '5',
          coveredThroughSequence: '5',
          availability: 'not_recorded',
          coverageReasons: ['not_recorded'],
          items: [],
          hasMore: false,
          nextCursor: null,
        },
      });
    if (path.endsWith('/tool-details/get'))
      return route.fulfill({
        json: {
          input: { path: 'note.txt' },
          inputStatus: 'available',
          output: 'hello',
          error: null,
          truncated: false,
          resultStatus: 'available',
          mediaOmitted: false,
        },
      });
    if (path.endsWith('/deliverables/query'))
      return route.fulfill({
        json: { data: [], nextCursor: null, hasMore: false },
      });
    if (path.endsWith('/events/stream'))
      return route.fulfill({
        contentType: 'text/event-stream',
        body: TRAJECTORY_LIVE_FRAME,
      });
    unexpected.push(path);
    return route.fulfill({ status: 500, json: { error: 'Unexpected' } });
  });
  return unexpected;
}
