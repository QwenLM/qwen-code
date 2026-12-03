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
const prefix = `EXAMPLE_EXTERNAL_SHELL_${runId.replaceAll('-', '')}`;
const report = {
  scenario: 'external-shell',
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

async function shellProof(sessionId, marker, workerService) {
  const before = await modelRequests();
  const turn = await turnEvents(sessionId, runId, eventCursors.get(sessionId));
  eventCursors.set(sessionId, turn.nextAfter);
  assert.ok(turn.approvals.length > 0, JSON.stringify(turn.events));
  assert.ok(
    turn.approvals.every(
      ({ operation }) => operation.action_resolution?.outcome === 'decided',
    ),
  );
  assert.equal(
    turn.events.filter((event) => event.type === 'turn.completed').length,
    1,
    JSON.stringify(turn.events),
  );
  assert.ok(JSON.stringify(turn.events).includes('EXAMPLE_EXTERNAL_SHELL_OK'));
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
    approvals: turn.approvals,
    toolCalls,
    toolResults,
    requests,
  });
  assert.deepEqual(
    toolCalls.map(({ name }) => name),
    ['write_file', 'read_file', 'run_shell_command'],
    JSON.stringify(toolCalls),
  );
  const fileName = `${marker}.write.txt`;
  const content = `${marker}_FILE_CONTENT`;
  assert.deepEqual(JSON.parse(toolCalls[0].arguments), {
    file_path: fileName,
    content,
  });
  assert.ok(
    toolResults.some(
      ({ tool_call_id: id, content: result }) =>
        id === toolCalls[1].id && JSON.stringify(result).includes(content),
    ),
  );
  assert.equal(await externalWorkspaceText(fileName, workerService), content);

  const shellFile = `${marker}.shell.txt`;
  const shellContent = `${marker}_SHELL_FILE`;
  assert.ok(JSON.stringify(toolCalls[2].arguments).includes(shellFile));
  assert.ok(
    toolResults.some(
      ({ tool_call_id: id, content: result }) =>
        id === toolCalls[2].id &&
        JSON.stringify(result).includes(`${marker}_SHELL_STDOUT`),
    ),
  );
  assert.equal(
    await externalWorkspaceText(shellFile, workerService),
    shellContent,
  );

  const workers = await externalWorkerEvidence();
  assert.ok(workers.workers.length > 0);
  const activeWorker = workers.workers.find(
    ({ endpoint }) => new URL(endpoint).hostname === workerService,
  );
  assert.ok(
    activeWorker,
    `Expected worker on ${workerService}: ${JSON.stringify(workers)}`,
  );
  assert.equal(activeWorker.state, 'RUNNING');
  assert.equal(
    activeWorker.storage.mountRoot,
    '/var/lib/qwen-managed-agent/workspace',
  );
  assert.equal(activeWorker.storage.continuity, 'confirms');
  assert.match(activeWorker.storage.storageRef, /^[a-f0-9]{64}$/);
  const record = {
    sessionId,
    marker,
    workerService,
    worker: activeWorker,
    file: { path: fileName, content },
    shellFile: { path: shellFile, content: shellContent },
    events: turn.events,
    approvals: turn.approvals,
    toolCalls,
    toolResults,
    modelRequests: requests,
    workers,
  };
  report.turns.push(record);
  assert.equal(await modelRequests(), before + 4);
  return record;
}

test(
  'external workspace executes real foreground Shell and file tools across isolated sessions',
  { timeout: 240_000 },
  async () => {
    let cleanupFailure;
    try {
      const { body: definition } = await request('/example/v1/definition', 200);
      assert.equal(definition.revision, '1');
      first = { definition };
      report.definition = definition;

      const sessionLanes = [
        { letter: 'A', workerService: 'external-worker' },
        { letter: 'B', workerService: 'external-worker-2' },
      ];
      const sessionSummaries = [];
      for (const { letter, workerService } of sessionLanes) {
        const marker = `${prefix}_${letter}_A`;
        const key = `external-shell-${runId}-${letter}`;
        const { body: session } = await createSession(marker, key);
        const id = session.id;
        first.id ??= id;
        sessions.push(id);
        assert.equal(session.workspace.workspace_id, 'example-workspace');
        assert.equal(session.workspace.state, 'ready');
        report.checks.push('definition-and-workspace');
        const firstTurn = await shellProof(id, marker, workerService);
        assert.equal(
          firstTurn.workers.workers.length,
          sessionSummaries.length + 1,
        );
        if (sessionSummaries.length > 0) {
          const previous = sessionSummaries[0];
          assert.notEqual(
            firstTurn.worker.provisionRequestId,
            previous.worker.provisionRequestId,
          );
          assert.notEqual(
            new URL(firstTurn.worker.endpoint).hostname,
            new URL(previous.worker.endpoint).hostname,
          );
          assert.equal(
            firstTurn.worker.storage.storageRef,
            previous.worker.storage.storageRef,
          );
          // Verify previous session's written and Shell files survived handoff on worker 2.
          assert.equal(
            await externalWorkspaceText(previous.file.path, workerService),
            previous.file.content,
          );
          assert.equal(
            await externalWorkspaceText(previous.shellFile.path, workerService),
            previous.shellFile.content,
          );
        }
        report.checks.push('approval-completed');
        report.checks.push('file-write-and-read');
        report.checks.push('shell-executed');

        const { body: second } = await request(
          `/v1/agents/sessions/${id}/user-messages`,
          200,
          {
            method: 'POST',
            headers: {
              'Idempotency-Key': `external-shell-next-${runId}-${letter}`,
            },
            body: JSON.stringify({
              action: 'submit',
              input: [{ type: 'input_text', text: `${prefix}_${letter}_B` }],
            }),
          },
        );
        assert.equal(second.paused, false);
        const secondTurn = await shellProof(
          id,
          `${prefix}_${letter}_B`,
          workerService,
        );
        assert.equal(
          secondTurn.worker.provisionRequestId,
          firstTurn.worker.provisionRequestId,
        );
        assert.equal(secondTurn.worker.endpoint, firstTurn.worker.endpoint);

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
        sessionSummaries.push({
          sessionId: id,
          workerService,
          worker: firstTurn.worker,
          file: firstTurn.file,
          shellFile: firstTurn.shellFile,
        });
        await closeAndDelete(id, `${runId}-${letter}`, report);
        closedSessions.add(id);
      }
      assert.equal(new Set(sessions).size, 2);
      assert.equal(
        new Set(sessionSummaries.map(({ worker }) => worker.provisionRequestId))
          .size,
        2,
      );
      assert.equal(
        new Set(
          sessionSummaries.map(
            ({ worker }) => new URL(worker.endpoint).hostname,
          ),
        ).size,
        2,
      );
      assert.equal(
        new Set(sessionSummaries.map(({ worker }) => worker.storage.storageRef))
          .size,
        1,
      );
      report.handoff = sessionSummaries;
      report.checks.push('multi-session-multi-turn');
      report.workerAfterClose = await externalWorkerEvidence();
      report.checks.push('external-shell-session-workers-isolated');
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
