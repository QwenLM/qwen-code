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
