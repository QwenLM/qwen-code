import assert from 'node:assert/strict';
import { test } from 'node:test';
import { randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import {
  closeAndDelete,
  modelEvidence,
  modelRequests,
  request,
  turnEvents,
  workspaceText,
} from './session-test-support.mjs';

const runId = randomUUID();
const marker = `EXAMPLE_HARNESS_CAPABILITIES_${runId}`;
const report = {
  scenario: 'harness-tools',
  runId,
  startedAt: new Date().toISOString(),
  checks: [],
  status: 'failed',
  shellTool: {
    requestedCapability: 'execute_shell_command',
    actualHostedTool: 'run_shell_command',
  },
};
let sessionId;

test(
  'Harness writes, reads and executes Shell in its bound Workspace',
  { timeout: 240_000 },
  async () => {
    let cleanupFailure;
    try {
      const { body: definition } = await request('/example/v1/definition', 200);
      const initialRequests = await modelRequests();
      const create = () =>
        request('/v1/agents/sessions', 202, {
          method: 'POST',
          headers: { 'Idempotency-Key': `harness-tools-${runId}` },
          body: JSON.stringify({
            agent_id: definition.id,
            agent_revision: definition.revision,
            input: [{ type: 'input_text', text: marker }],
            workspace: { workspace_id: 'example-workspace' },
          }),
        });
      const { body: session } = await create();
      sessionId = session.id;
      report.definition = definition;
      report.sessionId = sessionId;

      const turn = await turnEvents(sessionId, runId);
      report.events = turn.events;
      report.approvals = turn.approvals;
      assert.ok(turn.approvals.length > 0);
      assert.ok(
        turn.approvals.every(
          ({ operation }) => operation.action_resolution?.outcome === 'decided',
        ),
      );
      report.checks.push('approval-completed');
      assert.equal(
        turn.events.filter((event) => event.type === 'turn.completed').length,
        1,
      );
      assert.ok(
        JSON.stringify(turn.events).includes('EXAMPLE_HARNESS_CAPABILITIES_OK'),
      );
      report.checks.push('turn-completed');

      const models = await modelEvidence();
      const requests = models.requests.slice(initialRequests);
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
      ];
      const toolResults = requests
        .flatMap(({ messages }) => messages)
        .filter(({ role }) => role === 'tool');
      report.modelRequests = models.requests;
      assert.deepEqual(
        toolCalls.map(({ name }) => name),
        ['write_file', 'read_file', 'run_shell_command'],
      );
      report.toolCalls = toolCalls;
      report.toolResults = toolResults;

      const writeArguments = JSON.parse(toolCalls[0].arguments);
      assert.equal(writeArguments.file_path, `${marker}.write.txt`);
      assert.equal(writeArguments.content, `${marker}_FILE_CONTENT`);
      assert.equal(
        await workspaceText(writeArguments.file_path),
        `${marker}_FILE_CONTENT`,
      );
      report.writtenFile = {
        path: writeArguments.file_path,
        content: writeArguments.content,
      };
      report.checks.push('write-file-executed');

      assert.ok(
        toolResults.some(
          ({ tool_call_id: id, content }) =>
            id === toolCalls[1].id &&
            JSON.stringify(content).includes(`${marker}_FILE_CONTENT`),
        ),
      );
      report.checks.push('read-file-executed');

      assert.ok(
        JSON.stringify(toolCalls[2].arguments).includes(`${marker}.shell.txt`),
      );
      assert.ok(
        toolResults.some(
          ({ tool_call_id: id, content }) =>
            id === toolCalls[2].id &&
            JSON.stringify(content).includes(`${marker}_SHELL_STDOUT`),
        ),
      );
      assert.equal(
        await workspaceText(`${marker}.shell.txt`),
        `${marker}_SHELL_FILE`,
      );
      report.shellFiles = [
        { path: `${marker}.shell.txt`, content: `${marker}_SHELL_FILE` },
      ];
      report.checks.push('shell-executed');

      const { body: replay, headers } = await create();
      assert.equal(replay.id, sessionId);
      assert.equal(headers.get('x-qwen-idempotent-replay'), 'true');
      assert.equal(await modelRequests(), initialRequests + 4);
      report.checks.push('idempotent-replay');
      report.status = 'passed';
    } catch (error) {
      report.failure = error.stack ?? String(error);
      throw error;
    } finally {
      try {
        await closeAndDelete(sessionId, runId, report);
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
