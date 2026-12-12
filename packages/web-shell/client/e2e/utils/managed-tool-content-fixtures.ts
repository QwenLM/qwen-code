export const SESSION_ID = 'managed-s6-session';
export const TURN_ID = 'turn-1';
export const ITEM_ID = 'item-1';
export const ARTIFACT_ID = 'artifact-1';
export const REVISION = 'a'.repeat(64);
export const PREVIEW_TEXT = JSON.stringify(
  { status: 'ok', items: [1, 2, 3] },
  null,
  2,
);
export const PAGE_TEXT = 'hello from the captured stdout\n';
export const PAGE_BYTES = new TextEncoder().encode(PAGE_TEXT);

export const artifact = {
  object: 'agent.artifact',
  id: ARTIFACT_ID,
  session_id: SESSION_ID,
  result_id: 'result-1',
  revision: REVISION,
  stream_role: 'stdout',
  byte_length: PAGE_BYTES.byteLength,
  sha256: REVISION,
  media_type: 'text/plain',
  availability: 'available',
  created_at: 1,
};

export const toolResult = {
  id: 'result-1',
  session_id: SESSION_ID,
  turn_id: TURN_ID,
  item_id: ITEM_ID,
  projection_revision: 1,
  execution_status: 'success',
  capture_status: 'complete',
  delivery_status: 'committed',
  capture_scope: 'process_pipes',
  upstream_truncated: false,
  preview: {
    text: PREVIEW_TEXT,
    truncated: false,
    stream_id: 'stdout',
    source_start: 0,
    source_end: PREVIEW_TEXT.length,
  },
  artifacts: [artifact],
};

export const session = {
  sessionId: SESSION_ID,
  agentId: 'agent-a',
  status: 'active',
  title: 'S6 output fixture',
  createdAt: 1,
  updatedAt: 3,
  lastSequence: 3,
  activeTurn: {
    sessionId: SESSION_ID,
    turnId: TURN_ID,
    status: 'completed',
    submittedAt: 1,
  },
  environment: { state: 'ready' },
  workspace: {
    workspaceId: 'ws-a',
    cwdRelative: '.',
    contextRevision: 1,
    state: 'ready',
  },
  capabilities: { artifacts: true, workspaceTurns: true },
};

// Java wire events: the provider's projector maps these to the internal
// transcript types and requires coveredSequence on the transcript page.
export const events = [
  {
    sequence: 1,
    createdAt: 1000,
    type: 'turn.accepted',
    sessionId: SESSION_ID,
    turnId: TURN_ID,
    data: { input: [{ type: 'input_text', text: 'Run the report' }] },
  },
  {
    sequence: 2,
    createdAt: 2000,
    type: 'item.tool_call.updated',
    sessionId: SESSION_ID,
    turnId: TURN_ID,
    itemId: ITEM_ID,
    data: {
      status: 'completed',
      toolCallId: 'call-1',
      toolName: 'run_shell_command',
      result: toolResult,
    },
  },
  {
    sequence: 3,
    createdAt: 3000,
    type: 'turn.completed',
    sessionId: SESSION_ID,
    turnId: TURN_ID,
    data: {},
  },
];

const workspace = {
  workspaceId: 'ws-a',
  displayName: 'Project A',
  canCreateSession: true,
  state: 'active',
  defaultCwdRelative: '.',
};

/** JSON body for a Managed API POST path, or undefined for unknown paths. */
export function managedApiResponse(
  path: string,
  canReadContent: boolean,
): unknown | undefined {
  if (path.endsWith('/user-messages/query'))
    return { paused: false, messages: [] };
  if (path.endsWith('/workspace-extensions/query'))
    return { supported: false, extensions: [] };
  if (path.endsWith('/workspaces/worktrees/options'))
    return {
      supported: true,
      baseCommit: 'a'.repeat(40),
      branches: ['main'],
      currentBranch: 'main',
    };
  if (path.endsWith('/runtime-nodes/query'))
    return { supported: false, data: [] };
  if (path.endsWith('/sessions/query'))
    return { data: [session], hasMore: false };
  if (path.endsWith('/sessions/get')) return session;
  if (path.endsWith('/workspaces/query'))
    return {
      data: [workspace],
      hasMore: false,
      capabilities: { workspaceBinding: true },
    };
  if (path.endsWith('/workspaces/get')) return workspace;
  if (path.endsWith('/transcript/query'))
    return {
      items: [],
      events,
      coveredSequence: 3,
      olderCursor: null,
      hasMore: false,
    };
  if (path.endsWith('/session-skills/query')) return { skills: [] };
  if (path.endsWith('/tool-results/get'))
    return { result: toolResult, access: { can_read_content: true } };
  if (path.endsWith('/artifacts/get'))
    return { artifact, access: { can_read_content: canReadContent } };
  if (path.endsWith('/artifacts/query'))
    return {
      data: [{ artifact, access: { can_read_content: canReadContent } }],
      hasMore: false,
      nextCursor: null,
    };
  return undefined;
}
