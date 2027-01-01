import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdir, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import {
  closeAndDelete,
  modelEvidence,
  modelRequests,
  request,
  turnEvents,
} from './session-test-support.mjs';
import {
  externalWorkerEvidence,
  externalWorkspaceText,
} from './external-file-support.mjs';

const runId = randomUUID();
const prefix = `EXAMPLE_EXTERNAL_FILES_${runId.replaceAll('-', '')}`;
const report = {
  scenario: 'external-files',
  runId,
  startedAt: new Date().toISOString(),
  checks: [],
  status: 'failed',
  turns: [],
};
const sessions = [];
const closedSessions = new Set();
const eventCursors = new Map();
let first;

function createSession(marker, key) {
  return request('/v1/agents/sessions', 202, {
    method: 'POST',
    headers: { 'Idempotency-Key': key },
    body: JSON.stringify({
      agent_id: first.definition.id,
      agent_revision: first.definition.revision,
      input: [{ type: 'input_text', text: marker }],
      workspace: { workspace_id: 'example-workspace' },
    }),
  });
}

async function fileProof(sessionId, marker) {
  const before = await modelRequests();
  const turn = await turnEvents(sessionId, runId, eventCursors.get(sessionId));
  eventCursors.set(sessionId, turn.nextAfter);
  assert.equal(
    turn.events.filter((event) => event.type === 'turn.completed').length,
    1,
    JSON.stringify(turn.events),
  );
  assert.ok(JSON.stringify(turn.events).includes('EXAMPLE_EXTERNAL_FILES_OK'));
  const models = await modelEvidence();
  const requests = models.requests.slice(before);
  const toolCalls = [
    ...new Map(
      requests
        .flatMap(({ messages }) => messages)
        .filter(({ role }) => role === 'assistant')
        .flatMap(({ tool_calls: calls }) => calls ?? [])
        .map(({ id, function: fn }) => [
          id,
          { id, name: fn.name, arguments: fn.arguments },
        ]),
    ).values(),
  ].filter(({ arguments: args }) => args.includes(marker));
  const callIds = new Set(toolCalls.map(({ id }) => id));
  const toolResults = requests
    .flatMap(({ messages }) => messages)
    .filter(({ role, tool_call_id: id }) => role === 'tool' && callIds.has(id));
  (report.attempts ??= []).push({
    sessionId,
    marker,
    events: turn.events,
    toolCalls,
    toolResults,
    requests,
  });
  assert.deepEqual(
    toolCalls.map(({ name }) => name),
    ['write_file', 'read_file'],
    JSON.stringify(toolCalls),
  );
  const fileName = `${marker}.txt`;
  const content = `${marker}_FILE_CONTENT`;
  assert.deepEqual(JSON.parse(toolCalls[0].arguments), {
    file_path: fileName,
    content,
  });
  assert.ok(
    toolResults.some(
      ({ tool_call_id: id, content: result }) =>
        id === toolCalls[0].id && JSON.stringify(result).includes(fileName),
    ),
  );
  assert.ok(
    toolResults.some(
      ({ tool_call_id: id, content: result }) =>
        id === toolCalls[1].id && JSON.stringify(result).includes(content),
    ),
  );
  assert.equal(await externalWorkspaceText(fileName), content);
  const workers = await externalWorkerEvidence();
  assert.ok(workers.workers.length > 0);
  for (const worker of workers.workers) {
    assert.equal(worker.state, 'RUNNING');
    assert.equal(
      worker.storage.mountRoot,
      '/var/lib/qwen-managed-agent/workspace',
    );
    assert.equal(worker.storage.continuity, 'confirms');
  }
  const record = {
    sessionId,
    marker,
    file: { path: fileName, content },
    events: turn.events,
    approvals: turn.approvals,
    toolCalls,
    toolResults,
    modelRequests: requests,
    workers,
  };
  report.turns.push(record);
  assert.equal(await modelRequests(), before + 3);
  return record;
}

test(
  'external workspace executes real file tools and retains its registered worker',
  { timeout: 240_000 },
  async () => {
    let cleanupFailure;
    try {
      const { body: definition } = await request('/example/v1/definition', 200);
      assert.equal(definition.revision, '1');
      first = { definition };
      report.definition = definition;

      for (const letter of ['A', 'B']) {
        const marker = `${prefix}_${letter}_A`;
        const key = `external-files-${runId}-${letter}`;
        const { body: session } = await createSession(marker, key);
        const id = session.id;
        first.id ??= id;
        sessions.push(id);
        assert.equal(session.workspace.workspace_id, 'example-workspace');
        assert.equal(session.workspace.state, 'ready');
        report.checks.push('definition-and-workspace');
        await fileProof(id, marker);
        report.checks.push('file-write-and-read');

        const { body: second } = await request(
          `/v1/agents/sessions/${id}/user-messages`,
          200,
          {
            method: 'POST',
            headers: {
              'Idempotency-Key': `external-files-next-${runId}-${letter}`,
            },
            body: JSON.stringify({
              action: 'submit',
              input: [{ type: 'input_text', text: `${prefix}_${letter}_B` }],
            }),
          },
        );
        assert.equal(second.paused, false);
        await fileProof(id, `${prefix}_${letter}_B`);

        const beforeReplay = await modelRequests();
        const { body: replay, headers } = await createSession(marker, key);
        assert.equal(replay.id, id);
        assert.equal(headers.get('x-qwen-idempotent-replay'), 'true');
        const afterReplay = await modelRequests();
        assert.equal(afterReplay, beforeReplay);
        (report.replays ??= []).push({
          sessionId: id,
          beforeReplay,
          afterReplay,
        });
        report.checks.push('idempotent-replay');
      }
      assert.equal(new Set(sessions).size, 2);
      assert.equal(
        new Set(
          report.turns.flatMap(({ workers }) =>
            workers.workers.map(({ provisionRequestId }) => provisionRequestId),
          ),
        ).size,
        1,
      );
      report.checks.push('multi-session-multi-turn');

      for (const [index, sessionId] of sessions.entries()) {
        await closeAndDelete(sessionId, `${runId}-${index}`, report);
        closedSessions.add(sessionId);
      }
      report.workerResidentAfterClose = await externalWorkerEvidence();
      assert.ok(
        report.workerResidentAfterClose.workers.every(
          ({ state }) => state === 'RUNNING',
        ),
      );
      report.checks.push('external-worker-drained-resident');
      report.status = 'passed';
    } catch (error) {
      report.failure = error.stack ?? String(error);
      throw error;
    } finally {
      try {
        for (const [index, sessionId] of sessions.entries()) {
          if (!closedSessions.has(sessionId)) {
            await closeAndDelete(sessionId, `${runId}-${index}`, report);
            closedSessions.add(sessionId);
          }
        }
      } catch (error) {
        report.cleanupFailure = error.stack ?? String(error);
        report.status = 'failed';
        // Rethrowing here would replace the body's error; surface it after the
        // block instead.
        cleanupFailure = error;
      } finally {
        report.finishedAt = new Date().toISOString();
        const directory = process.env.E2E_REPORT_DIR;
        if (directory) {
          await mkdir(directory, { recursive: true });
          await writeFile(
            `${directory}/report.json`,
            `${JSON.stringify(report, null, 2)}\n`,
          );
        }
      }
    }
    if (cleanupFailure) {
      throw cleanupFailure;
    }
  },
);
