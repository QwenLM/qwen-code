import assert from 'node:assert/strict';
import { test } from 'node:test';
import { randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import {
  closeAndDelete,
  mcpEvidence,
  modelEvidence,
  request,
  turnEvents,
  until,
} from './session-test-support.mjs';

const runId = randomUUID();
const report = {
  scenario: 'packaged-skill-suite',
  runId,
  startedAt: new Date().toISOString(),
  checks: [],
  status: 'failed',
};
let sessionId;

test(
  'pre-registered Definition loads and executes real Skill, Suite and MCP inputs on external worker',
  { timeout: 240_000 },
  async () => {
    let cleanupFailure;
    try {
      const { body: definition } = await request('/example/v1/definition', 200);
      const { body: initialExtensionPins } = await request(
        '/example/v1/extension-pins',
        200,
      );
      assert.equal(definition.revision, '1');
      assert.match(definition.id, /^agent_[0-9a-f]{32}$/);
      assert.equal(initialExtensionPins.length, 2);
      report.definition = definition;
      report.extensionPins = initialExtensionPins;

      const { body: observations } = await until(
        'source package reads',
        () => request('/example/v1/source-observations', 200),
        ({ body }) => body.open === 2,
      );
      report.sourceBeforeSession = observations;

      const sourceImport = (reference, key, expected = 200) =>
        request(
          '/v1/agents/workspaces/example-workspace/extensions/source-imports',
          expected,
          {
            method: 'POST',
            headers: { 'Idempotency-Key': key },
            body: JSON.stringify({
              reference,
              target: { platform: 'linux', arch: 'any' },
            }),
          },
        );
      const sourceReference = {
        providerId: 'example',
        kind: 'skill',
        resourceId: 'direct-skill',
        revision: '1.0.0',
      };
      const { body: replayedImport } = await sourceImport(
        sourceReference,
        'example-source-skill-direct-skill-1.0.0',
      );
      assert.equal(replayedImport.state, 'settled');
      assert.ok(
        initialExtensionPins.some(
          (pin) =>
            pin.extensionId === replayedImport.pin.extensionId &&
            pin.packageRevision === replayedImport.pin.packageRevision &&
            pin.packageDigest === replayedImport.pin.packageDigest,
        ),
      );
      const { body: afterReplay } = await request(
        '/example/v1/source-observations',
        200,
      );
      assert.deepEqual(afterReplay, observations);
      report.replayedImport = replayedImport;
      report.checks.push('source-import-cache-reused');

      const { body: selectedSkill } = await sourceImport(
        { ...sourceReference, revision: '1.1.0' },
        'example-source-skill-direct-skill-1.1.0',
      );
      assert.equal(selectedSkill.state, 'settled');
      assert.equal(
        selectedSkill.pin.extensionId,
        replayedImport.pin.extensionId,
      );
      assert.equal(
        selectedSkill.pin.packageRevision,
        replayedImport.pin.packageRevision + 1,
      );
      assert.match(selectedSkill.pin.packageDigest, /^[a-f0-9]{64}$/);
      const extensionPins = [
        selectedSkill.pin,
        ...initialExtensionPins.filter(
          (pin) => pin.extensionId !== selectedSkill.pin.extensionId,
        ),
      ];
      assert.equal(extensionPins.length, 2);
      report.selectedSkill = selectedSkill;
      report.checks.push('selected-package-version');

      const { body: conflict } = await sourceImport(
        { ...sourceReference, revision: '1.1.0' },
        'example-source-skill-direct-skill-1.0.0',
        409,
      );
      assert.equal(conflict.error?.code, 'idempotency_conflict');
      report.idempotencyConflict = conflict;
      report.checks.push('source-conflict-refused');

      // Pin the exact open count after the explicit 1.1.0 upgrade (+1) and before
      // session execution so execution-time opens (expected delta: 0) are attributed cleanly.
      const { body: sourceBeforeExecution } = await request(
        '/example/v1/source-observations',
        200,
      );
      assert.equal(sourceBeforeExecution.open, observations.open + 1);
      report.sourceBeforeExecution = sourceBeforeExecution;

      const create = () =>
        request('/v1/agents/sessions', 202, {
          method: 'POST',
          headers: { 'Idempotency-Key': `extension-${runId}` },
          body: JSON.stringify({
            agent_id: definition.id,
            agent_revision: definition.revision,
            input: [
              { type: 'input_text', text: `EXAMPLE_EXTENSION_PROOF_${runId}` },
            ],
            workspace: { workspace_id: 'example-workspace' },
            extensionPins,
          }),
        });
      const { body: session } = await create();
      sessionId = session.id;
      report.sessionId = sessionId;

      const { body: activated } = await until(
        'extension activation',
        () => request(`/v1/agents/sessions/${sessionId}/extensions`, 200),
        ({ body }) => body.revision >= 1 && body.extensions?.length === 2,
        30_000,
      );
      for (const pin of extensionPins) {
        assert.ok(
          activated.extensions.some(
            (actual) =>
              actual.extensionId === pin.extensionId &&
              actual.packageRevision === pin.packageRevision &&
              actual.packageDigest === pin.packageDigest &&
              actual.settingsRevision === pin.settingsRevision,
          ),
        );
      }
      assert.equal(activated.operation.state, 'active');
      report.activated = activated;
      report.checks.push('native-definition', 'extension-pins-active');

      const turn = await turnEvents(sessionId, runId);
      report.approvals = turn.approvals;
      assert.equal(
        turn.events.filter((event) => event.type === 'turn.completed').length,
        1,
      );
      assert.ok(JSON.stringify(turn.events).includes('EXAMPLE_EXTENSIONS_OK'));

      const models = await modelEvidence();
      const toolMessages = models.requests
        .flatMap(({ messages }) => messages)
        .filter((message) => message.role === 'tool');
      assert.ok(
        toolMessages.some((message) =>
          JSON.stringify(message).includes('EXAMPLE_DIRECT_SKILL_LOADED'),
        ),
      );
      assert.ok(
        toolMessages.some((message) =>
          JSON.stringify(message).includes('EXAMPLE_SUITE_SKILL_LOADED'),
        ),
      );
      report.modelRequests = models.requests;
      report.checks.push('direct-skill-loaded', 'suite-skill-loaded');

      const mcp = mcpEvidence('external-worker-1');
      const methods = mcp
        .filter((entry) => entry.event === 'mcp.request')
        .map((entry) => entry.method);
      assert.ok(methods.includes('tools/list'));
      assert.equal(
        methods.filter((method) => method === 'tools/call').length,
        1,
      );
      const call = mcp.find((entry) => entry.method === 'tools/call');
      assert.equal(call.params.name, 'example-proof');
      assert.equal(call.params.arguments.value, 'EXAMPLE_MCP_PAYLOAD');
      report.mcpEvidence = mcp;
      report.checks.push('mcp-list-and-call');

      const observationsAfterExecution = await request(
        '/example/v1/source-observations',
        200,
      );
      assert.equal(
        observationsAfterExecution.body.open,
        sourceBeforeExecution.open,
      );
      assert.equal(
        observationsAfterExecution.body.resolve,
        sourceBeforeExecution.resolve + extensionPins.length,
      );
      report.sourceAfterSession = observationsAfterExecution.body;
      report.checks.push('runtime-uses-native-packages');

      const { body: replay, headers } = await create();
      assert.equal(replay.id, sessionId);
      assert.equal(headers.get('x-qwen-idempotent-replay'), 'true');
      assert.equal((await modelEvidence()).count, 4);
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
