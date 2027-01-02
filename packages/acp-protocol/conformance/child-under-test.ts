/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { MethodName } from '../src/child/contract.js';
import type { MemoryImportPlanResult } from '../src/child/families/memory.js';
import type {
  ACTIVE_WORK_HEARTBEAT_META_KEY,
  CHANNEL_LIVENESS_META_KEY,
  CHANNEL_STARTUP_PROFILE_META_KEY,
  SESSION_RETIREMENT_RECEIPT_META_KEY,
} from '../src/child/meta-keys.js';

/** What the daemon offers in its handshake and a child may leave out. */
export type OptionalCapability =
  | typeof ACTIVE_WORK_HEARTBEAT_META_KEY
  | typeof CHANNEL_LIVENESS_META_KEY
  | typeof CHANNEL_STARTUP_PROFILE_META_KEY
  | typeof SESSION_RETIREMENT_RECEIPT_META_KEY;

/** What a case needs the model to do. Each child has tools of its own for it. */
export interface Actions {
  readFile: { path: string };
  /** The file does not exist yet. */
  createFile: { path: string; content: string };
  /** Starts the shell command and ends the tool call while it still runs. */
  runInBackground: { command: string };
  generateVideo: { prompt: string };
  /** Prompts the session at these times for as long as it is open. */
  promptLater: { cron: string; prompt: string };
  /** The same with a task that the daemon keeps for this session. */
  scheduleTask: { cron: string; prompt: string };
  /** Answers a request for a title, in a child that has a tool for that. */
  giveTitle: { title: string };
  /** The same for a request for an agent definition. */
  giveAgent: { name: string; description: string; systemPrompt: string };
  /** The same for a request for a plan of an import into the memory. */
  giveImportPlan: MemoryImportPlanResult;
  useSkill: { name: string };
  /** In the background, the tool call ends while the agent still runs. */
  startAgent: { description: string; prompt: string; background: boolean };
  /** Only for a child where a session has no team until it makes one. */
  createTeam: { name: string };
  /** Starts an agent as a member of the session's team. */
  startTeammate: { name: string; prompt: string };
  createSubSession: {
    prompt: string;
    completion: 'sent' | 'first-turn';
    name?: string;
    workspace?: string;
    /** An existing session, to send the prompt to. */
    sessionId?: string;
  };
  listSubSessions: Record<string, never>;
  waitForSubSessions: { taskIds: string[]; timeoutMs: number };
  /** Reads a session that the prompt mentions as `@session:<id>`. */
  readSession: { sessionId: string; cursor?: string };
  /** Ends the watch of a pull request, after a prompt with `/autofix-pr`. */
  endWatch: { pr: number };
  /** Adds the link to the references of the session. */
  addSource: { title: string; url: string };
  /** The other three are for a session that the user talks to. */
  captureScreen: Record<string, never>;
  listThreads: { limit: number };
  speak: { message: string };
}

export interface ToolCall {
  name: string;
  input: Record<string, unknown>;
}

export interface Launch {
  command: string;
  args: string[];
  env: Record<string, string>;
}

/**
 * How the conformance cases start one ACP child and what it does not do yet.
 * A child's team keeps this next to the child, as the default export of a
 * module, and runs the cases with QWEN_ACP_CONFORMANCE_CHILD set to its path.
 */
export interface ChildUnderTest {
  name: string;
  /**
   * The command that starts the child. `env` has the variables the daemon
   * sets and an isolated HOME.
   */
  launch(sandbox: {
    home: string;
    cwd: string;
    /**
     * Every model request must go here. Set up two models, for a switch. The
     * settings also have to allow workflows and agent teams, and to ask for
     * permission; the cases grant it.
     */
    modelBaseUrl: string;
    /** An OpenAI Videos service; `env` makes Node.js trust its certificate. */
    videoBaseUrl: string;
    /**
     * A shell command to set up as a hook on the user's prompts. It prints
     * `{"terminalSequence": "…"}`.
     */
    promptHook: string;
    /** One for a hook that runs after each tool call that worked. */
    toolHook: string;
    env: Record<string, string>;
  }): Launch | Promise<Launch>;
  /** The child's tool call for each action; leave out what it has no tool for. */
  toolCalls: {
    [A in keyof Actions]?: (input: Actions[A]) => ToolCall;
  };
  /**
   * What the child does not support yet, each with the reason or a link. A
   * listed case passes only while the child really lacks it: it answers the
   * request with -32601, or never sends the request or notification.
   */
  unsupported: {
    capabilities?: Partial<Record<OptionalCapability, string>>;
    daemonToChildRequests?: Partial<Record<MethodName, string>>;
    childToDaemonRequests?: Partial<Record<MethodName, string>>;
    childToDaemonNotifications?: Partial<Record<MethodName, string>>;
  };
  /** How long to wait for a message from the child; 10 seconds by default. */
  waitMs?: number;
  /**
   * Optional overrides for children whose auto-memory storage layout or model
   * reply format differs from the legacy 0.x CLI (e.g. JSON-only forks storing
   * under `<home>/.qwen/memory`).
   */
  memory?: {
    userDir(sandbox: { home: string; runtimeDir: string }): string;
    projectDir(sandbox: {
      home: string;
      runtimeDir: string;
      project: string;
    }): Promise<string> | string;
    rememberProposal?(input: {
      scope: 'user' | 'project';
      name: string;
      description: string;
      type: 'user' | 'project';
      content: string;
    }): string;
    forgetReply?(ids: readonly string[]): string;
    forgetCandidateId?(scope: 'user' | 'project', fileName: string): string;
  };
}
