import assert from 'node:assert/strict';
import { test } from 'node:test';
import { randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import {
  closeAndDelete,
  modelEvidence,
  request,
  until,
} from './session-test-support.mjs';

const runId = randomUUID();
const report = {
  scenario: 'skill-loading',
  runId,
  startedAt: new Date().toISOString(),
  checks: [],
  status: 'failed',
};
let sessionId;

test(
  'native inline Skill is invoked by the real Hosted runtime',
  { timeout: 240_000 },
  async () => {
    let cleanupFailure;
    try {
      const { body: definition } = await request('/example/v1/definition', 200);
      const create = () =>
        request('/v1/agents/sessions', 202, {
          method: 'POST',
          headers: { 'Idempotency-Key': `skill-${runId}` },
          body: JSON.stringify({
            agent_id: definition.id,
            agent_revision: definition.revision,
            input: [
              {
                type: 'input_text',
                text: `EXAMPLE_SKILL_SINGLE_TURN_${runId}`,
              },
            ],
            workspace: { workspace_id: 'example-workspace' },
          }),
        });
      const initialRequests = (await modelEvidence()).count;
      const { body: session } = await create();
      sessionId = session.id;
      report.definition = definition;
      report.sessionId = sessionId;
      report.checks.push('native-definition');

      const { body: events } = await until(
        'Skill-invoked Turn completion',
        () =>
          request(
            `/v1/agents/sessions/${sessionId}/events?after=0&limit=100`,
            200,
          ),
        ({ body }) =>
          body.data.some((event) =>
            ['turn.completed', 'turn.failed'].includes(event.type),
          ),
      );
      assert.equal(
        events.data.filter((event) => event.type === 'turn.completed').length,
        1,
        JSON.stringify(events.data),
      );
      const models = await modelEvidence();
      report.events = events.data;
      report.modelRequests = models.requests;
      assert.ok(
        JSON.stringify(events.data).includes('EXAMPLE_NATIVE_SKILL_TURN_OK'),
      );

      const requests = models.requests;
      assert.equal(models.count, initialRequests + 2);
      assert.ok(
        requests[0].tools.some((tool) => tool.function.name === 'skill'),
      );
      const toolResults = requests
        .flatMap(({ messages }) => messages)
        .filter((message) => message.role === 'tool');
      assert.ok(
        toolResults.some((message) =>
          JSON.stringify(message).includes('EXAMPLE_NATIVE_SKILL_LOADED'),
        ),
      );
      report.toolResults = toolResults;
      report.terminalEvent = events.data.find(
        (event) => event.type === 'turn.completed',
      );
      report.checks.push('skill-call-observed', 'turn-completed');

      const { body: replay, headers } = await create();
      assert.equal(replay.id, sessionId);
      assert.equal(headers.get('x-qwen-idempotent-replay'), 'true');
      assert.equal((await modelEvidence()).count, initialRequests + 2);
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
