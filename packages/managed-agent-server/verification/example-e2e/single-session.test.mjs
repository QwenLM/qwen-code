import assert from 'node:assert/strict';
import { test } from 'node:test';
import { randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import {
  closeAndDelete,
  modelRequests,
  request,
  until,
} from './session-test-support.mjs';

const runId = randomUUID();
const report = {
  scenario: 'single-session-single-turn',
  runId,
  startedAt: new Date().toISOString(),
  checks: [],
  status: 'failed',
};
let sessionId;

test(
  'a native Agent completes one Workspace Session and one Turn',
  { timeout: 240_000 },
  async () => {
    let cleanupFailure;
    try {
      const { body: definition } = await request('/example/v1/definition', 200);
      assert.equal(definition.object, 'agent');
      assert.equal(definition.revision, '1');
      assert.match(definition.id, /^agent_[0-9a-f]{32}$/);
      const { body: extensionPins } = await request(
        '/example/v1/extension-pins',
        200,
      );
      const expectedExtensions =
        process.env.EXAMPLE_EXTENSIONS_ENABLED === '1' ? 2 : 0;
      assert.equal(extensionPins.length, expectedExtensions);
      assert.equal(
        (await request('/example/v1/source-observations', 200)).body.open,
        0,
      );
      report.definition = definition;
      report.extensionPins = extensionPins;
      report.checks.push('native-definition');

      const create = () =>
        request('/v1/agents/sessions', 202, {
          method: 'POST',
          headers: { 'Idempotency-Key': `create-${runId}` },
          body: JSON.stringify({
            agent_id: definition.id,
            agent_revision: definition.revision,
            input: [{ type: 'input_text', text: `EXAMPLE_ONE_TURN_${runId}` }],
            workspace: { workspace_id: 'example-workspace' },
            ...(expectedExtensions ? { extensionPins } : {}),
          }),
        });
      const initialModelRequests = await modelRequests();
      const { body: session } = await create();
      sessionId = session.id;
      report.sessionId = sessionId;
      report.checks.push('session-accepted');

      const { body: events } = await until(
        'turn completion',
        () =>
          request(
            `/v1/agents/sessions/${sessionId}/events?after=0&limit=100`,
            200,
          ),
        ({ body }) =>
          body.data.some((event) => event.type === 'turn.completed'),
      );
      const terminals = events.data.filter(
        (event) => event.type === 'turn.completed',
      );
      assert.equal(terminals.length, 1);
      assert.ok(JSON.stringify(events.data).includes('EXAMPLE_SINGLE_TURN_OK'));
      assert.equal(await modelRequests(), initialModelRequests + 1);
      const { body: turns } = await request(
        `/v1/agents/sessions/${sessionId}/turns`,
        200,
      );
      assert.equal(turns.data.length, 1);
      assert.equal(turns.data[0].status, 'completed');
      const { body: saved } = await request(
        `/v1/agents/sessions/${sessionId}`,
        200,
      );
      assert.equal(saved.agent_id, definition.id);
      assert.equal(saved.agent_revision, definition.revision);
      assert.equal(
        saved.agent_digest,
        definition.digest.replace(/^sha256:/, ''),
      );
      assert.equal(saved.workspace.workspace_id, 'example-workspace');
      report.savedSession = saved;
      report.turnId = turns.data[0].id;
      report.terminalEvent = terminals[0];
      report.checks.push('single-turn-completed');

      const { body: replay, headers } = await create();
      assert.equal(replay.id, sessionId);
      assert.equal(headers.get('x-qwen-idempotent-replay'), 'true');
      assert.equal(await modelRequests(), initialModelRequests + 1);
      const { body: replayTurns } = await request(
        `/v1/agents/sessions/${sessionId}/turns`,
        200,
      );
      assert.equal(replayTurns.data.length, 1);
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
