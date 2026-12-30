import assert from 'node:assert/strict';
import { test } from 'node:test';
import { randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import {
  closeAndDelete,
  mcpEvidence,
  modelEvidence,
  modelRequests,
  request,
  turnEvents,
} from './session-test-support.mjs';

const runId = randomUUID();
const report = {
  scenario: 'agent-definition',
  runId,
  startedAt: new Date().toISOString(),
  checks: [],
  status: 'failed',
};
let sessionId;

test(
  'pre-registered Agent executes its inline Skill and pinned MCP',
  { timeout: 240_000 },
  async () => {
    let cleanupFailure;
    try {
      const { body: definition } = await request('/example/v1/definition', 200);
      const initialRequests = await modelRequests();
      const create = () =>
        request('/v1/agents/sessions', 202, {
          method: 'POST',
          headers: { 'Idempotency-Key': `agent-definition-${runId}` },
          body: JSON.stringify({
            agent_id: definition.id,
            agent_revision: definition.revision,
            input: [
              {
                type: 'input_text',
                text: `EXAMPLE_AGENT_CAPABILITIES_${runId}`,
              },
            ],
            workspace: { workspace_id: 'example-workspace' },
          }),
        });
      const { body: session } = await create();
      sessionId = session.id;
      report.definition = definition;
      report.sessionId = sessionId;
      report.checks.push('native-definition');

      const turn = await turnEvents(sessionId, runId);
      report.events = turn.events;
      report.approvals = turn.approvals;
      assert.equal(
        turn.events.filter((event) => event.type === 'turn.completed').length,
        1,
      );
      assert.ok(
        JSON.stringify(turn.events).includes('EXAMPLE_AGENT_CAPABILITIES_OK'),
      );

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
      report.toolCalls = toolCalls;
      report.toolResults = toolResults;
      assert.equal(toolCalls.length, 2);
      assert.equal(toolCalls[0].name, 'skill');
      assert.deepEqual(JSON.parse(toolCalls[0].arguments), {
        skill: 'native-proof',
      });
      assert.ok(
        toolResults.some((message) =>
          JSON.stringify(message).includes('EXAMPLE_NATIVE_SKILL_LOADED'),
        ),
      );
      report.checks.push('inline-skill-invoked');

      const mcp = mcpEvidence();
      report.mcpEvidence = mcp;
      assert.equal(
        mcp.some((entry) => entry.event === 'mcp.fixture.error'),
        false,
      );
      assert.ok(mcp.some((entry) => entry.method === 'resources/list'));
      assert.ok(mcp.some((entry) => entry.method === 'prompts/list'));
      assert.ok(mcp.some((entry) => entry.method === 'tools/list'));
      const calls = mcp.filter((entry) => entry.method === 'tools/call');
      assert.equal(calls.length, 1);
      assert.equal(calls[0].params.name, 'example-proof');
      assert.equal(calls[0].params.arguments.value, 'EXAMPLE_MCP_PAYLOAD');
      const declaration = requests
        .flatMap(({ tools }) => tools ?? [])
        .find(({ function: fn }) => fn.name === toolCalls[1].name);
      assert.ok(declaration);
      assert.ok(
        declaration.function.description.includes('MCP server: "example-mcp"'),
      );
      assert.ok(
        declaration.function.description.includes('MCP tool: "example-proof"'),
      );
      report.mcpDeclaration = declaration;
      assert.ok(
        toolResults.some((message) =>
          JSON.stringify(message).includes(
            'EXAMPLE_MCP_RESULT:EXAMPLE_MCP_PAYLOAD',
          ),
        ),
      );
      report.checks.push('mcp-list-and-call');

      const { body: replay, headers } = await create();
      assert.equal(replay.id, sessionId);
      assert.equal(headers.get('x-qwen-idempotent-replay'), 'true');
      assert.equal(await modelRequests(), initialRequests + 3);
      report.modelRequestCount = models.count;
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
