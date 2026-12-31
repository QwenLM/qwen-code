/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterAll, afterEach, beforeAll, beforeEach, expect, it } from 'vitest';
import type { MethodName } from '../src/child/contract.js';
import type { Actions, ChildUnderTest } from './child-under-test.js';
import {
  NotReceivedError,
  startDaemon,
  type Daemon,
  type MessageKind,
} from './daemon.js';
import {
  callTool,
  reply,
  startFakeModel,
  type FakeModel,
  type Step,
} from './fake-model.js';
import {
  startFakeVideoService,
  type FakeVideoService,
} from './fake-video-service.js';
import { createSandbox, type Sandbox } from './sandbox.js';

/** What a case works with. The cases of one file share one child. */
interface CaseContext {
  daemon: Daemon;
  model: FakeModel;
  /** The user's home directory, with the settings in `.qwen`. */
  home: string;
  /** The workspace the child runs in. */
  project: string;
  runtimeDir: string;
  /** The temp directory of the child. */
  tmp: string;
  child: ChildUnderTest;
  /** Starts the child again, for this case and those that follow it. */
  restart(): Promise<Daemon>;
  /** A model answer that does this with the child's own tool. */
  act<A extends keyof Actions>(action: A, input: Actions[A]): Step;
  /** Has the model take these steps in a turn of its own, and then end it. */
  take(
    sessionId: string,
    steps: Step | Step[],
    /** The prompt, without the marker of the steps. */
    text?: string,
  ): Promise<{
    promptId: string;
    /** What the model was sent last, the results of its tools included. */
    told: string;
  }>;
}

type Case = (context: CaseContext) => Promise<void>;

/** The child has no tool that would make it send what the case waits for. */
class NoToolError extends Error {}

const child = await loadChild();
const startup = new AbortController();
let sandbox: Sandbox | undefined;
let model: FakeModel | undefined;
let videos: FakeVideoService | undefined;
let daemon: Daemon | undefined;

async function start(): Promise<void> {
  daemon = await startDaemon(
    child,
    sandbox!,
    {
      modelBaseUrl: model!.baseUrl,
      videoBaseUrl: videos!.baseUrl,
      videoCaFile: videos!.caFile,
    },
    startup.signal,
  );
  await daemon.handshake;
}

beforeAll(async () => {
  sandbox = await createSandbox();
  model = await startFakeModel();
  videos = await startFakeVideoService(sandbox.home);
  await start();
});
beforeEach(async () => {
  await daemon?.reset();
});
afterEach(async () => {
  await daemon?.reset();
});
afterAll(async () => {
  startup.abort();
  await daemon?.stop();
  await model?.close();
  await videos?.close();
  await sandbox?.cleanup();
});

async function loadChild(): Promise<ChildUnderTest> {
  const file = process.env['QWEN_ACP_CONFORMANCE_CHILD'];
  const module = file
    ? await import(pathToFileURL(path.resolve(file)).href)
    : await import('./children/legacy-cli.js');
  return (module as { default: ChildUnderTest }).default;
}

const run = (body: Case) =>
  body({
    daemon: daemon!,
    model: model!,
    async take(sessionId, steps, text = 'Do it') {
      const promptId = randomUUID();
      const marker = model!.script(...[steps].flat(), reply('done'));
      await daemon!.prompt(sessionId, `${text} ${marker}`, promptId);
      const told = JSON.stringify(model!.requests(marker).at(-1)?.messages);
      return { promptId, told };
    },
    home: sandbox!.home,
    project: sandbox!.project,
    runtimeDir: sandbox!.runtimeDir,
    tmp: sandbox!.tmp,
    child,
    async restart() {
      await daemon!.stop();
      await start();
      return daemon!;
    },
    act(action, input) {
      const call = child.toolCalls[action];
      if (!call) throw new NoToolError(`${child.name} has no tool: ${action}`);
      return callTool(call(input));
    },
  });

/**
 * Runs the case, or, when the child lists the method as unsupported, requires
 * the case to fail because the child lacks the method.
 */
function define(
  title: string,
  unsupported: string | undefined,
  isLacking: (failure: unknown) => boolean,
  body: Case,
): void {
  if (unsupported === undefined) {
    it(title, () => run(body));
    return;
  }
  it(`${title} (unsupported: ${unsupported})`, async () => {
    const failure = await run(body).then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(
      failure,
      `${child.name} supports this now; take it off its unsupported list`,
    ).toBeDefined();
    if (!isLacking(failure)) throw failure;
  });
}

export const conformance = {
  /**
   * Standard ACP and the handshake: what any child has to do. No private
   * method may decide whether it passes.
   */
  scenario(name: string, body: Case): void {
    it(`scenario: ${name}`, () => run(body));
  },

  /** A request the daemon sends. Send valid params before checking invalid ones. */
  daemonToChildRequest(method: MethodName, body: Case): void {
    define(
      `daemon -> child request ${method}`,
      child.unsupported.daemonToChildRequests?.[method],
      (failure) => daemon!.notImplemented.get(failure) === method,
      body,
    );
  },

  /** A request the child sends. */
  childToDaemonRequest(method: MethodName, body: Case): void {
    define(
      `child -> daemon request ${method}`,
      child.unsupported.childToDaemonRequests?.[method],
      isNeverSent('request', method),
      body,
    );
  },

  /** A notification the child sends. */
  childToDaemonNotification(method: MethodName, body: Case): void {
    define(
      `child -> daemon notification ${method}`,
      child.unsupported.childToDaemonNotifications?.[method],
      isNeverSent('notification', method),
      body,
    );
  },
};

// One name can be both a request and a notification.
const isNeverSent =
  (kind: MessageKind, method: MethodName) => (failure: unknown) =>
    (failure instanceof NoToolError && !daemon!.hasReceived(kind, method)) ||
    (failure instanceof NotReceivedError &&
      failure.kind === kind &&
      failure.method === method &&
      !failure.received.some(
        (message) => message.kind === kind && message.method === method,
      ));
