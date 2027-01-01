/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash } from 'node:crypto';
import type { FunctionDeclaration } from '@google/genai';
import {
  ARGS_MAX_DEPTH,
  extractAndStripMeta,
} from '@qwen-code/qwen-code-core/agents/runtime/workflow-sandbox.js';
import { WORKFLOW_NAME_PATTERN } from '@qwen-code/qwen-code-core/agents/runtime/workflow-saved.js';
import type { DefinitionPin } from '@qwen-code/qwen-code-core/managed-runtime/managed-extension-record.js';

/** The posture of a managed workflow's agents, stated once for the
 * declaration and the admission refusal. */
export const HOSTED_WORKFLOW_TEXT_ONLY_AGENTS =
  'In this profile agent() runs text-only agents: they carry no tools and use nothing on the host, so tools, agentType, isolation and workingDir are unavailable; model, effort and schema still apply.';

/**
 * #13803 (K1): launch one child Session that runs one workflow instead of a
 * prompt. The script is the complete definition: the child executes exactly
 * these bytes, digest-pinned from the launch on and re-verified before it
 * runs. The result crosses on the same arms as a child agent — background
 * by default through a durable notification, or folded into this tool
 * result when run_in_background is false.
 */
export const HOSTED_WORKFLOW_TOOL: FunctionDeclaration = {
  name: 'workflow',
  description: `Launch one workflow as an independent child Session of this Workspace. The script is deterministic JavaScript with the injected globals phase(), log(), agent(), parallel(), pipeline(), args and budget, and cannot import anything; Date and Math.random() throw. ${HOSTED_WORKFLOW_TEXT_ONLY_AGENTS} Runs in the background by default: the run settles later and its result arrives as a notification input. With run_in_background false the call waits and returns the run result directly. Saved-workflow names, script paths, resume and nesting are unavailable in this profile: pass the complete script inline.`,
  parametersJsonSchema: {
    type: 'object',
    properties: {
      script: {
        type: 'string',
        description:
          'The complete workflow source, optionally starting with a literal `export const meta = {...}` whose name labels the run.',
      },
      args: {
        description:
          'Optional structured JSON value bound to the `args` global.',
      },
      run_in_background: {
        type: 'boolean',
        description:
          'Run the workflow in the background and notify at completion (default true).',
      },
    },
    required: ['script'],
    additionalProperties: false,
  },
};

/**
 * Walk one `args` value for nesting the launch could not commit. The
 * value sits one level under the tool input the protocol digest walks, so
 * the walk starts there and refuses exactly where that digest would throw
 * (64 levels under the input; the sandbox's own ARGS_MAX_DEPTH is the
 * same bound, counted from `args`, so it is never the tighter one). The
 * model fixes the value and retries; nothing commits and no slot or quota
 * is spent.
 */
export function workflowArgsRefusal(value: unknown): string | undefined {
  const stack: Array<{ node: unknown; depth: number }> = [
    { node: value, depth: 1 },
  ];
  while (stack.length > 0) {
    const { node, depth } = stack.pop()!;
    if (depth > ARGS_MAX_DEPTH) {
      return `Hosted workflow args nest more than ${ARGS_MAX_DEPTH - 1} levels deep, past what the launch can commit (depth_limit).`;
    }
    if (node === null || typeof node !== 'object') {
      continue;
    }
    for (const item of Object.values(node)) {
      stack.push({ node: item, depth: depth + 1 });
    }
  }
  return undefined;
}

/**
 * The launch-time definition pin of an inline workflow (#13803 decision
 * 2): id+revision classify, the digest binds the exact bytes the child
 * executes. Inline sources need no revision counter, so revision 1 is the
 * convention, as in the child agent's own pin.
 */
export function workflowDefinitionPin(script: string): DefinitionPin {
  const meta = extractAndStripMeta(script).meta;
  const name =
    meta && WORKFLOW_NAME_PATTERN.test(meta.name) ? meta.name : 'unnamed';
  return Object.freeze({
    definitionId: `workflow/${name}`,
    definitionRevision: 1,
    definitionDigest: createHash('sha256').update(script, 'utf8').digest('hex'),
  });
}
