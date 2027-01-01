/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * @fileoverview Per-turn system prompt resolver shared by every host surface.
 *
 * A turn's prompt depends on the *effective model*, which is only known once the
 * request is about to be sent. Hosts capture the prompt source and policy via
 * `createTurnPromptResolver()` and resolve the prompt after request preparation,
 * when tool availability for the turn is known.
 */

import process from 'node:process';
import type { Model } from '../provider/model/model.js';
import {
  isQwenServerModel,
  type QoderListedModel,
} from '../qoder/models/qoder-model-fields.js';
import type { AgentLoopContext } from '../config/agent-loop-context.js';
import {
  getPromptPolicySnapshot,
  type PromptPolicySnapshot,
} from '../config-service/features/promptPolicy.js';
import { generatedMemoryPromptVersion } from '../memory/auto-memory-prompt.js';
import {
  resolveLocalPromptMode,
  resolvePromptPolicy,
  SIMPLE_SYSTEM_PROMPT_ENV,
  type LocalPromptMode,
} from './bundle-resolver.js';
import { buildSystemPromptResultForTurn } from './build-system-prompt.js';
import {
  readPromptBehaviorOverrides,
  type PromptBehaviorOverrides,
} from './behavior-policy.js';
import { resolveEffectivePromptSource } from './effective-prompt.js';
import {
  createMemoryPromptInput,
  createPromptRenderInputs,
} from './render-inputs.js';
import type { SystemPromptAssembler } from './system-prompt-assembler.js';
import type {
  AgentDefinitionLike,
  PromptAssemblyContext,
  PromptBuildResult,
  PromptRenderInputs,
  PromptSurface,
  SdkMemoryPromptState,
} from './types.js';

export interface TurnPromptResolverOptions {
  /** Host context used to read tools / skills / language for render inputs. */
  readonly agentLoopContext: AgentLoopContext;
  readonly sessionId: string;
  readonly cwd: string;
  readonly promptSurface: PromptSurface;
  readonly assembler: SystemPromptAssembler | undefined;
  readonly overrideSystemPrompt?: string;
  readonly customSystemPrompt?: string;
  /** Runtime `--append-system-prompt` equivalent for this turn. */
  readonly appendSystemPrompt?: string;
  /**
   * Startup-level CLI append. SDK runtime append replaces it; other surfaces
   * merge it ahead of their runtime append.
   */
  readonly cliAppendSystemPrompt?: string;
  readonly mainThreadAgentDefinition?: AgentDefinitionLike;
  readonly sdkMemoryState?: SdkMemoryPromptState;
  /** Invoked after every build so hosts can cache the rendered prompt. */
  readonly onResult?: (result: PromptBuildResult) => void;
}

export type TurnPromptResolver = (
  effectiveModel: string,
  selectedModel?: Model,
) => Promise<PromptBuildResult>;

function resolveFixedSdkMemoryState(
  state: SdkMemoryPromptState,
  effectiveModel: string,
  policy:
    | {
        readonly policy: PromptPolicySnapshot;
        readonly localMode: LocalPromptMode;
      }
    | undefined,
): SdkMemoryPromptState {
  if (!policy || state.owner !== 'sdk' || !('promptsByBundle' in state)) {
    return state;
  }
  const bundle = resolvePromptPolicy({ effectiveModel, ...policy }).bundle;
  return Object.freeze({
    owner: 'sdk',
    prompt: state.promptsByBundle[bundle],
    version: generatedMemoryPromptVersion(bundle),
    shapeKey: state.shapeKey,
  });
}

/**
 * Prepares the turn-stable half of the prompt and returns a resolver that
 * finishes the model-dependent half.
 */
export async function createTurnPromptResolver(
  options: TurnPromptResolverOptions,
): Promise<TurnPromptResolver> {
  const {
    agentLoopContext,
    promptSurface,
    assembler,
    appendSystemPrompt,
    cliAppendSystemPrompt,
    onResult,
  } = options;
  const sdkMemoryState: SdkMemoryPromptState = options.sdkMemoryState ?? {
    owner: 'native',
  };
  // The three raw prompt inputs only matter here: `resolvedSource` carries the
  // selected source's fixed body from this point on.
  const resolvedSource = resolveEffectivePromptSource({
    overrideSystemPrompt: options.overrideSystemPrompt,
    mainThreadAgentDefinition: options.mainThreadAgentDefinition,
    customSystemPrompt: options.customSystemPrompt,
  });

  const source = resolvedSource.source;
  const assembledPolicy =
    source === 'default'
      ? {
          source,
          policy: getPromptPolicySnapshot(),
          behaviorOverrides: readPromptBehaviorOverrides(),
          localMode: resolveLocalPromptMode(process.env[SIMPLE_SYSTEM_PROMPT_ENV]),
        }
      : undefined;
  let cachedAssembly: AssembledPromptPrep | undefined;
  let assembledModel: Model | string | undefined;
  let assembledToolNames: string | undefined;
  const fixedSdkMemoryPolicy =
    assembledPolicy === undefined &&
    sdkMemoryState.owner === 'sdk' &&
    'promptsByBundle' in sdkMemoryState
      ? Object.freeze({
          policy: getPromptPolicySnapshot(),
          localMode: resolveLocalPromptMode(
            process.env[SIMPLE_SYSTEM_PROMPT_ENV],
          ),
        })
      : undefined;

  return async (effectiveModel, selectedModel) => {
    const renderModel = selectedModel ?? effectiveModel;
    const declaredToolNames = assembledPolicy
      ? (await agentLoopContext.toolRegistry.getSchema(effectiveModel)).map(
          ({ name }) => name,
        )
      : undefined;
    const toolNamesKey = declaredToolNames
      ? JSON.stringify([...new Set(declaredToolNames)].sort())
      : undefined;
    if (
      assembledPolicy &&
      (assembledModel !== renderModel || assembledToolNames !== toolNamesKey)
    ) {
      // A model, permission or visibility change can alter the next request's
      // tools even when its model stays the same. Schema array identity is not
      // stable after async filters, so cache by the actual declared name set.
      cachedAssembly = {
        ...assembledPolicy,
        renderInputs: createPromptRenderInputs(
          agentLoopContext,
          assembledPolicy.source,
          promptSurface,
          sdkMemoryState,
          effectiveModel,
          declaredToolNames,
        ),
      };
      assembledModel = renderModel;
      assembledToolNames = toolNamesKey;
    }
    const assembled = cachedAssembly;
    let frontendGuidance: PromptAssemblyContext['frontendGuidance'];
    const profile = assembled?.policy.behaviorByModel?.[effectiveModel];
    if (
      assembled &&
      (assembled.behaviorOverrides.frontendGuidance ??
        profile?.frontendGuidance) === true &&
      assembled.renderInputs.outputStyle?.keepCodingInstructions !== false
    ) {
      const { config } = agentLoopContext;
      const model =
        selectedModel ??
        (config.hasModelProviderManager()
          ? await config.getModelProviderManager().getModel(effectiveModel)
          : undefined);
      if (model?.key === effectiveModel && isSystemCatalogModel(model)) {
        frontendGuidance = { text: profile?.frontendGuidanceText };
      }
    }
    const sdkMemoryStateForTurn = resolveFixedSdkMemoryState(
      sdkMemoryState,
      effectiveModel,
      fixedSdkMemoryPolicy,
    );
    const result = await buildSystemPromptResultForTurn(assembler, {
      resolvedSource,
      promptSurface,
      appendSystemPrompt,
      cliAppendSystemPrompt,
      ...(assembled
        ? {
            assemblyContext: buildAssemblyContext(
              {
                ...assembled,
                // Bundle policy stays pinned for the turn; refresh memory input
                // from the current session configuration.
                renderInputs: {
                  ...assembled.renderInputs,
                  memory: createMemoryPromptInput(
                    agentLoopContext,
                    assembled.source,
                    promptSurface,
                    sdkMemoryState,
                  ),
                },
              },
              promptSurface,
              effectiveModel,
              frontendGuidance,
            ),
          }
        : {}),
      sdkMemoryState: sdkMemoryStateForTurn,
    });
    onResult?.(result);
    return result;
  };
}

/**
 * Turn-stable half of an assembled prompt. `undefined` for fixed sources
 * (override / custom / agent), which render no sections at all.
 */
type AssembledPromptPrep = {
  readonly source: 'default';
  readonly renderInputs: PromptRenderInputs;
  readonly policy: PromptPolicySnapshot;
  readonly localMode: LocalPromptMode;
  readonly behaviorOverrides: PromptBehaviorOverrides;
};

function isSystemCatalogModel(model: QoderListedModel): boolean {
  return isQwenServerModel(model) && model.catalogSource === 'system';
}

function buildAssemblyContext(
  prep: AssembledPromptPrep,
  surface: PromptSurface,
  effectiveModel: string,
  frontendGuidance: PromptAssemblyContext['frontendGuidance'],
): PromptAssemblyContext {
  const resolvedPolicy = resolvePromptPolicy({
    effectiveModel,
    localMode: prep.localMode,
    policy: prep.policy,
    behaviorOverrides: prep.behaviorOverrides,
  });
  const modelBehavior =
    prep.policy.behaviorByModel &&
    Object.hasOwn(prep.policy.behaviorByModel, effectiveModel)
      ? prep.policy.behaviorByModel[effectiveModel]
      : undefined;
  return Object.freeze({
    source: 'default',
    bundle: resolvedPolicy.bundle,
    frontendGuidance,
    skillApplicabilityGuidance:
      modelBehavior?.skillApplicabilityGuidance === true,
    agentExplicitRequestGuidance:
      modelBehavior?.agentExplicitRequestGuidance === true,
    surface,
    renderInputs: prep.renderInputs,
    enabledSectionGates: resolvedPolicy.enabledSectionGates,
    communication: resolvedPolicy.communication,
  });
}
