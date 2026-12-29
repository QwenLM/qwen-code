import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';

const baseUrl = process.env.EXAMPLE_BASE_URL ?? 'http://127.0.0.1:18080';
const modelUrl = process.env.EXAMPLE_MODEL_ADMIN_URL ?? 'http://127.0.0.1:3191';

export async function request(path, expected, options = {}) {
  const response = await fetch(new URL(path, baseUrl), {
    ...options,
    headers: {
      'X-Qwen-Tenant-Id': 'example',
      'X-Example-Actor-Id': 'example-actor',
      ...(options.body ? { 'content-type': 'application/json' } : {}),
      ...options.headers,
    },
    signal: AbortSignal.timeout(15_000),
  });
  const body = await response.text();
  let json;
  try {
    json = body ? JSON.parse(body) : undefined;
  } catch {
    json = body;
  }
  assert.equal(
    response.status,
    expected,
    `${options.method ?? 'GET'} ${path}: ${body}`,
  );
  return { body: json, headers: response.headers };
}

export async function modelEvidence() {
  const response = await fetch(`${modelUrl}/__example/requests`, {
    signal: AbortSignal.timeout(5_000),
  });
  assert.equal(response.status, 200);
  return response.json();
}

export async function modelRequests() {
  return (await modelEvidence()).count;
}

export function mcpEvidence(service = 'example-1') {
  const output = execFileSync(
    'docker',
    [
      'exec',
      `${process.env.EXAMPLE_COMPOSE_PROJECT}-${service}`,
      'cat',
      '/var/lib/qwen-managed-agent/mcp-evidence.jsonl',
    ],
    { encoding: 'utf8', timeout: 15_000 },
  );
  return output
    .trim()
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

export async function until(label, read, accept, timeout = 90_000) {
  const deadline = Date.now() + timeout;
  let last;
  let lastError;
  do {
    try {
      last = await read();
      if (accept(last)) return last;
    } catch (error) {
      lastError = error;
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  } while (Date.now() < deadline);
  throw new Error(
    `${label} did not settle: ${JSON.stringify(last)}; ${lastError ?? ''}`,
  );
}

export async function closeAndDelete(sessionId, runId, report) {
  if (!sessionId) return;
  const { body: close } = await request(
    `/v1/agents/sessions/${sessionId}/close`,
    202,
    {
      method: 'POST',
      headers: { 'Idempotency-Key': `close-${runId}` },
    },
  );
  const { body: settledClose } = await until(
    'close',
    () =>
      request(`/v1/agents/sessions/${sessionId}/operations/${close.id}`, 200),
    ({ body }) => body.status === 'completed',
  );
  const { body: deletion } = await request(
    `/v1/agents/sessions/${sessionId}`,
    202,
    {
      method: 'DELETE',
      headers: { 'Idempotency-Key': `delete-${runId}` },
    },
  );
  const { body: settledDeletion } = await until(
    'delete',
    () =>
      request(
        `/v1/agents/sessions/${sessionId}/operations/${deletion.id}`,
        200,
      ),
    ({ body }) => body.status === 'completed',
  );
  await request(`/v1/agents/sessions/${sessionId}`, 404);
  (report.lifecycle ??= []).push({
    sessionId,
    close: settledClose,
    deletion: settledDeletion,
  });
  report.cleanup = 'closed-deleted-confirmed';
}

export async function workspaceText(fileName) {
  return execFileSync(
    'docker',
    [
      'exec',
      `${process.env.EXAMPLE_COMPOSE_PROJECT}-example-1`,
      'cat',
      `/var/lib/qwen-managed-agent/workspace/${fileName}`,
    ],
    { encoding: 'utf8', timeout: 15_000 },
  );
}

export async function turnEvents(sessionId, runId, after = 0) {
  let nextAfter = after;
  const seenSequences = new Set();
  const collectedEvents = [];
  const answered = new Set();
  const approvals = [];
  const deadline = Date.now() + 180_000;
  while (Date.now() < deadline) {
    const { body: page } = await request(
      `/v1/agents/sessions/${sessionId}/actions`,
      200,
    );
    for (const pending of page.data) {
      if (answered.has(pending.id)) continue;
      const path = `/v1/agents/sessions/${sessionId}/actions/${pending.id}`;
      const { body: action } = await request(path, 200);
      assert.equal(action.kind, 'permission', JSON.stringify(action));
      const { body: operation } = await request(`${path}/responses`, 202, {
        method: 'POST',
        headers: { 'Idempotency-Key': `approval-${runId}-${pending.id}` },
        body: JSON.stringify({
          kind: 'permission',
          input_revision: action.input_revision,
          policy_revision: action.policy_revision,
          option_id: 'allow',
        }),
      });
      const { body: settled } = await until(
        `permission ${pending.id}`,
        () =>
          request(
            `/v1/agents/sessions/${sessionId}/operations/${operation.id}`,
            200,
          ),
        ({ body }) => body.status === 'completed',
        15_000,
      );
      answered.add(pending.id);
      approvals.push({ action, operation: settled });
    }
    const { body: events } = await request(
      `/v1/agents/sessions/${sessionId}/events?after=${nextAfter}&limit=100`,
      200,
    );
    for (const event of events.data) {
      if (!seenSequences.has(event.sequence)) {
        seenSequences.add(event.sequence);
        collectedEvents.push(event);
      }
      nextAfter = Math.max(nextAfter, event.sequence);
    }
    if (
      collectedEvents.some((event) =>
        ['turn.completed', 'turn.failed'].includes(event.type),
      )
    ) {
      return { events: collectedEvents, approvals, nextAfter };
    }
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
  throw new Error(`Turn did not settle: ${sessionId}`);
}
