/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  SESSION_ID,
  app,
  headers,
  state,
  store,
} from './hosted-harness-session.test-helper.js';
import {
  useToolApprovals,
  waitFor,
} from './hosted-harness-session-approvals.test-helper.js';
import { createHash, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { create as createTar } from 'tar';
import supertest from 'supertest';
import { describe, expect, it, vi } from 'vitest';
import { compileManagedExtensionPackage } from '@qwen-code/qwen-code-core/extension/managed-package.js';
import { prepareManagedPackageImport } from '@qwen-code/qwen-code-core/extension/managed-package-import.js';
import { HostedWorkspaceBroker } from './hosted-workspace-broker.js';
import { MANAGED_EXTENSION_DEVELOPER_CAPABILITY_DIGEST } from './managed-extension-profile.js';
import { ManagedExtensionRuntime } from './managed-extension-runtime.js';

const TARGET = { platform: 'linux', arch: 'any' } as const;

async function prepareExtensionArchive(
  name: string,
  manifest: Record<string, unknown>,
  skills: ReadonlyArray<{
    readonly dir: string;
    readonly name: string;
    readonly description: string;
    readonly body: string;
  }>,
) {
  const sourceRoot = path.join(state.root, `${name}-source`);
  const entries = ['qwen-extension.json'];
  await mkdir(sourceRoot, { recursive: true });
  await writeFile(
    path.join(sourceRoot, 'qwen-extension.json'),
    JSON.stringify(manifest),
  );
  for (const skill of skills) {
    const dir = path.join(sourceRoot, 'skills', skill.dir);
    await mkdir(dir, { recursive: true });
    await writeFile(
      path.join(dir, 'SKILL.md'),
      `---\nname: ${skill.name}\ndescription: ${skill.description}\n---\n${skill.body}`,
    );
    entries.push(`skills/${skill.dir}/SKILL.md`);
  }
  const archive = path.join(state.root, `${name}.tar.gz`);
  await createTar({ cwd: sourceRoot, file: archive, gzip: true }, entries);
  return prepareManagedPackageImport(
    archive,
    {
      sourceKind: 'extension',
      sourceDigest: createHash('sha256')
        .update(await readFile(archive))
        .digest('hex'),
      target: TARGET,
      compilerVersion: 1,
    },
    { destination: path.join(state.root, `${name}-compiled`) },
  );
}

async function mountExtensionRuntime(
  prepared: Awaited<ReturnType<typeof prepareExtensionArchive>>,
  directoryName: string,
) {
  const runtime = new ManagedExtensionRuntime({
    executionMode: 'developer-process-group',
    directory: path.join(state.root, directoryName),
    admitted: async (sessionId) => sessionId === SESSION_ID,
    idle: () => true,
    compile: async (root, _pin, _env, _sessionId, publishedManifest) => {
      const compiled = await compileManagedExtensionPackage(root, {
        target: TARGET,
      });
      if (
        publishedManifest !== undefined &&
        !isDeepStrictEqual(compiled.manifest, publishedManifest)
      ) {
        throw new Error('Extension published manifest conflicts.');
      }
      return compiled.contributions;
    },
    drain: async () => undefined,
    install: async () => undefined,
  });
  await runtime.cache.upload(
    prepared.packageDigest,
    createReadStream(prepared.archivePath),
  );
  vi.spyOn(
    HostedWorkspaceBroker.prototype,
    'capabilityDigest',
    'get',
  ).mockReturnValue(MANAGED_EXTENSION_DEVELOPER_CAPABILITY_DIGEST);
  vi.mocked(HostedWorkspaceBroker.prototype.warm).mockImplementation(
    async function (this: HostedWorkspaceBroker) {
      this.runtime = {
        bindingId: 'binding',
        generation: '1',
        workspaceGeneration: '1',
      };
    },
  );
  return vi
    .spyOn(HostedWorkspaceBroker.prototype, 'extensionControl')
    .mockImplementation(async (operation) => {
      switch (operation.kind) {
        case 'extension-status':
          return {
            ...(await runtime.operationStatus(
              SESSION_ID,
              operation.operationId,
            )),
          };
        case 'extension-prepare':
          return {
            ...(await runtime.prepare(SESSION_ID, operation.command, {
              ...operation,
              packageManifests: { sample: prepared.manifest },
            })),
          };
        case 'extension-activate':
          return {
            ...(await runtime.activate(SESSION_ID, operation.operationId)),
          };
        default:
          throw new Error(`Unexpected extension operation: ${operation.kind}`);
      }
    });
}

async function sendPromptAndWait(
  server: Awaited<ReturnType<typeof app>>,
  clientId: string,
  text: string,
  expectedModelCalls: number,
) {
  const promptId = randomUUID();
  const prompt = [{ type: 'text', text }];
  await headers(supertest(server).post(`/session/${SESSION_ID}/prompt`))
    .set('X-Qwen-Client-Id', clientId)
    .send({
      promptId,
      prompt,
      payloadDigest: `sha256:${createHash('sha256').update(JSON.stringify(prompt)).digest('hex')}`,
    })
    .expect(202);
  await waitFor(async () => {
    expect(state.model).toHaveBeenCalledTimes(expectedModelCalls);
    const status = await headers(
      supertest(server).get(`/session/${SESSION_ID}/status`),
    )
      .set('X-Qwen-Client-Id', clientId)
      .expect(200);
    expect(status.body).toMatchObject({
      hasActivePrompt: false,
      recoveryBlocked: false,
    });
  });
  return promptId;
}

describe('Hosted Harness extension skillStates defaults', () => {
  useToolApprovals();

  it('honors skillStates defaults for model and user invocation across apply and session reload', async () => {
    const prepared = await prepareExtensionArchive(
      'skill-states',
      {
        name: 'suite',
        version: '1.0.0',
        skillStates: { available: true, 'opt-in': false },
      },
      [
        {
          dir: 'available',
          name: 'available',
          description: 'Enabled by manifest',
          body: 'AVAILABLE_INSTRUCTIONS',
        },
        {
          dir: 'opt-in',
          name: 'opt-in',
          description: 'Disabled by manifest',
          body: 'OPT_IN_INSTRUCTIONS',
        },
        {
          dir: 'implicit',
          name: 'implicit',
          description: 'Default enabled when omitted',
          body: 'IMPLICIT_INSTRUCTIONS',
        },
      ],
    );
    const control = await mountExtensionRuntime(
      prepared,
      'runtime-skill-states',
    );

    const definition = {
      managedSessionStore: store(),
      toolProfile: 'hosted-workspace-shell/1',
      initialSelection: {
        operationId: randomUUID(),
        actorKey: 'a'.repeat(64),
        expectedRevision: 0,
        extensions: [
          {
            extensionId: 'sample',
            packageRevision: 1,
            packageDigest: prepared.packageDigest,
          },
        ],
      },
    };

    const assertCatalog = async (
      { signal, toolTurn, skills, promptId }: Parameters<typeof state.model>[0],
      replyText: string,
    ) => {
      expect(skills?.instructions()).toContain('suite:available');
      expect(skills?.instructions()).toContain('suite:implicit');
      expect(skills?.instructions()).not.toContain('suite:opt-in');

      expect(skills?.invocations('/suite:available')).toEqual([
        'suite:available',
      ]);
      expect(skills?.invocations('/suite:implicit')).toEqual([
        'suite:implicit',
      ]);
      expect(skills?.invocations('/suite:opt-in')).toEqual([]);
      expect(
        skills?.validationError({ skill: 'suite:opt-in' }, 'user'),
      ).toContain('not published');

      const declarations = await toolTurn!.declarations(signal);
      const skillTool = declarations.find((decl) => decl.name === 'skill');
      expect(skillTool).toBeDefined();
      expect(
        (
          skillTool?.parametersJsonSchema as {
            properties?: { skill?: { enum?: string[] } };
          }
        )?.properties?.skill?.enum,
      ).toEqual(['suite:available', 'suite:implicit']);

      expect(promptId).toBeTruthy();
      const activePromptId = promptId!;

      const availableArgs = { skill: 'suite:available' };
      const availableResult = await toolTurn!.execute(
        [
          {
            name: 'skill',
            args: availableArgs,
            callId: `call-available-${replyText}`,
            prompt_id: activePromptId,
            isClientInitiated: false,
          },
        ],
        [
          {
            functionCall: {
              name: 'skill',
              id: `call-available-${replyText}`,
              args: availableArgs,
            },
          },
        ],
        'test-model',
        signal,
      );
      expect(JSON.stringify(availableResult)).toContain(
        'AVAILABLE_INSTRUCTIONS',
      );

      const userAvailableResult = await toolTurn!.execute(
        [
          {
            name: 'skill',
            args: availableArgs,
            callId: `call-user-available-${replyText}`,
            prompt_id: activePromptId,
            isClientInitiated: true,
          },
        ],
        [
          {
            functionCall: {
              name: 'skill',
              id: `call-user-available-${replyText}`,
              args: availableArgs,
            },
          },
        ],
        'test-model',
        signal,
      );
      expect(JSON.stringify(userAvailableResult)).toContain(
        'AVAILABLE_INSTRUCTIONS',
      );

      const implicitArgs = { skill: 'suite:implicit' };
      const implicitResult = await toolTurn!.execute(
        [
          {
            name: 'skill',
            args: implicitArgs,
            callId: `call-implicit-${replyText}`,
            prompt_id: activePromptId,
            isClientInitiated: false,
          },
        ],
        [
          {
            functionCall: {
              name: 'skill',
              id: `call-implicit-${replyText}`,
              args: implicitArgs,
            },
          },
        ],
        'test-model',
        signal,
      );
      expect(JSON.stringify(implicitResult)).toContain('IMPLICIT_INSTRUCTIONS');

      const optInArgs = { skill: 'suite:opt-in' };
      const optInResult = await toolTurn!.execute(
        [
          {
            name: 'skill',
            args: optInArgs,
            callId: `call-opt-in-${replyText}`,
            prompt_id: activePromptId,
            isClientInitiated: false,
          },
        ],
        [
          {
            functionCall: {
              name: 'skill',
              id: `call-opt-in-${replyText}`,
              args: optInArgs,
            },
          },
        ],
        'test-model',
        signal,
      );
      expect(JSON.stringify(optInResult)).toContain('not published');
      expect(JSON.stringify(optInResult)).not.toContain('OPT_IN_INSTRUCTIONS');

      const userOptInResult = await toolTurn!.execute(
        [
          {
            name: 'skill',
            args: optInArgs,
            callId: `call-user-opt-in-${replyText}`,
            prompt_id: activePromptId,
            isClientInitiated: true,
          },
        ],
        [
          {
            functionCall: {
              name: 'skill',
              id: `call-user-opt-in-${replyText}`,
              args: optInArgs,
            },
          },
        ],
        'test-model',
        signal,
      );
      expect(JSON.stringify(userOptInResult)).toContain('not published');
      expect(JSON.stringify(userOptInResult)).not.toContain(
        'OPT_IN_INSTRUCTIONS',
      );

      return { text: replyText, model: 'test-model' };
    };

    const server = await app(true);
    const created = await headers(supertest(server).post('/session'))
      .send({
        ...definition,
        sessionId: SESSION_ID,
        sessionScope: 'thread',
      })
      .expect(200);

    state.model.mockImplementationOnce((input) =>
      assertCatalog(input, 'initial-turn'),
    );
    await sendPromptAndWait(
      server,
      created.body.clientId as string,
      'Check skills before reload',
      1,
    );
    await expect(state.model.mock.results[0]!.value).resolves.toMatchObject({
      text: 'initial-turn',
    });

    await headers(supertest(server).post(`/session/${SESSION_ID}/detach`))
      .set('X-Qwen-Client-Id', created.body.clientId as string)
      .expect(204);

    const reloadedServer = await app(true);
    const loaded = await headers(
      supertest(reloadedServer).post(`/session/${SESSION_ID}/load`),
    )
      .send(definition)
      .expect(200);

    state.model.mockImplementationOnce((input) =>
      assertCatalog(input, 'reloaded-turn'),
    );
    await sendPromptAndWait(
      reloadedServer,
      loaded.body.clientId as string,
      '/suite:opt-in check after reload',
      2,
    );
    await expect(state.model.mock.results[1]!.value).resolves.toMatchObject({
      text: 'reloaded-turn',
    });
    expect(
      control.mock.calls.filter(
        ([operation]) => operation.kind === 'extension-prepare',
      ),
    ).toHaveLength(1);
  });

  it('omits the skill tool and preserves published manifest compatibility when every skill defaults to false', async () => {
    const prepared = await prepareExtensionArchive(
      'all-disabled',
      {
        name: 'quiet',
        version: '1.0.0',
        skillStates: { 'opt-in': false },
      },
      [
        {
          dir: 'opt-in',
          name: 'opt-in',
          description: 'Disabled by manifest',
          body: 'OPT_IN_ONLY_INSTRUCTIONS',
        },
      ],
    );
    expect(prepared.manifest.components).toEqual(['skills']);
    await mountExtensionRuntime(prepared, 'runtime-all-disabled');

    const server = await app(true);
    const created = await headers(supertest(server).post('/session'))
      .send({
        sessionId: SESSION_ID,
        sessionScope: 'thread',
        managedSessionStore: store(),
        toolProfile: 'hosted-workspace-shell/1',
        initialSelection: {
          operationId: randomUUID(),
          actorKey: 'b'.repeat(64),
          expectedRevision: 0,
          extensions: [
            {
              extensionId: 'sample',
              packageRevision: 1,
              packageDigest: prepared.packageDigest,
            },
          ],
        },
      })
      .expect(200);

    state.model.mockImplementationOnce(async ({ signal, toolTurn, skills }) => {
      expect(skills?.instructions()).toBeUndefined();
      expect(skills?.invocations('/quiet:opt-in')).toEqual([]);
      const declarations = await toolTurn!.declarations(signal);
      expect(
        declarations.find((decl) => decl.name === 'skill'),
      ).toBeUndefined();
      return { text: 'no-active-skills', model: 'test-model' };
    });
    await sendPromptAndWait(
      server,
      created.body.clientId as string,
      '/quiet:opt-in',
      1,
    );
    await expect(state.model.mock.results[0]!.value).resolves.toMatchObject({
      text: 'no-active-skills',
    });
  });

  it('retains default-enabled behavior for older manifests that omit skillStates', async () => {
    const prepared = await prepareExtensionArchive(
      'legacy-no-skill-states',
      {
        name: 'legacy',
        version: '1.0.0',
      },
      [
        {
          dir: 'available',
          name: 'available',
          description: 'Legacy enabled skill',
          body: 'LEGACY_AVAILABLE_INSTRUCTIONS',
        },
        {
          dir: 'opt-in',
          name: 'opt-in',
          description: 'Legacy second skill',
          body: 'LEGACY_OPT_IN_INSTRUCTIONS',
        },
      ],
    );
    await mountExtensionRuntime(prepared, 'runtime-legacy-no-skill-states');

    const server = await app(true);
    const created = await headers(supertest(server).post('/session'))
      .send({
        sessionId: SESSION_ID,
        sessionScope: 'thread',
        managedSessionStore: store(),
        toolProfile: 'hosted-workspace-shell/1',
        initialSelection: {
          operationId: randomUUID(),
          actorKey: 'c'.repeat(64),
          expectedRevision: 0,
          extensions: [
            {
              extensionId: 'sample',
              packageRevision: 1,
              packageDigest: prepared.packageDigest,
            },
          ],
        },
      })
      .expect(200);

    state.model.mockImplementationOnce(async ({ signal, toolTurn, skills }) => {
      expect(skills?.invocations('/legacy:available')).toEqual([
        'legacy:available',
      ]);
      expect(skills?.invocations('/legacy:opt-in')).toEqual(['legacy:opt-in']);
      const declarations = await toolTurn!.declarations(signal);
      const skillTool = declarations.find((decl) => decl.name === 'skill');
      expect(
        (
          skillTool?.parametersJsonSchema as {
            properties?: { skill?: { enum?: string[] } };
          }
        )?.properties?.skill?.enum,
      ).toEqual(['legacy:available', 'legacy:opt-in']);
      return { text: 'legacy-all-enabled', model: 'test-model' };
    });
    await sendPromptAndWait(
      server,
      created.body.clientId as string,
      'Check legacy manifest skills',
      1,
    );
    await expect(state.model.mock.results[0]!.value).resolves.toMatchObject({
      text: 'legacy-all-enabled',
    });
  });
});
