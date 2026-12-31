/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { InputModalities } from './contentGenerator.js';
import { normalize } from './tokenLimits.js';
import { lookupModelCatalog } from '../models/model-catalog.js';
import {
  parseModelReasoningCapabilities,
  reasoningModelName,
} from './reasoning-effort.js';

const FULL_MULTIMODAL: InputModalities = {
  image: true,
  pdf: true,
  audio: true,
  video: true,
};

/**
 * Ordered regex patterns: most specific -> most general (first match wins).
 * Default for unknown models is text-only (empty object = all false).
 */
const MODALITY_PATTERNS: Array<[RegExp, InputModalities]> = [
  // -------------------
  // Google Gemini — full multimodal
  // -------------------
  [/^gemini-3/, FULL_MULTIMODAL],
  [/^gemini-/, FULL_MULTIMODAL],

  // -------------------
  // OpenAI — image by default for all gpt/o-series models
  // -------------------
  [/^gpt-5/, { image: true }],
  [/^gpt-/, { image: true }],
  [/^o\d/, { image: true }],

  // -------------------
  // Anthropic Claude — image + pdf
  // -------------------
  [/^claude-/, { image: true, pdf: true }],

  // -------------------
  // Alibaba / Qwen
  // -------------------
  // Qwen Omni models: full multimodal (image + audio + video) — the omni
  // harness targets these. Must precede the qwen3.x-plus/qwen fallbacks:
  // "qwen3.5-omni-plus" would otherwise match /^qwen/ and be text-only.
  [/^qwen\d*\.?\d*-omni/, FULL_MULTIMODAL],
  [/^qwen-omni/, FULL_MULTIMODAL],
  // Qwen Plus models: image + video support
  [/^qwen3\.5-plus/, { image: true, video: true }],
  [/^qwen3\.6-plus/, { image: true, video: true }],
  [/^qwen3\.7-plus/, { image: true, video: true }],
  // The stable Qwen 3.8 chat models accept images and video. Max variants
  // without catalog metadata default to image input.
  [/^qwen3\.8-flash/, { image: true, video: true }],
  [/^qwen3\.8-plus/, { image: true, video: true }],
  [/^qwen3\.8-max$/, { image: true, video: true }],
  [/^qwen3\.8-max/, { image: true }],
  // qwen4-max is native multimodal (text/image/video input). Named ahead of
  // the text-only /^qwen/ fallback so a served id without catalog metadata
  // still accepts media.
  [/^qwen4-max/, { image: true, video: true }],
  [/^coder-model$/, { image: true, video: true }],

  // Qwen VL (vision-language) models: image + video
  [/^qwen-vl-/, { image: true, video: true }],
  // Ollama names these `qwen3-vl:8b` and `qwen2.5vl:7b`, so the tag strip
  // leaves a bare `qwen3-vl` or a `qwen2.5vl` with no hyphen.
  [/^qwen3-?vl(?:-|$)/, { image: true, video: true }],
  // Open-weight Qwen2-VL / Qwen2.5-VL, including sizes and quantized builds
  // the bundled catalog has no entry for (32B, 3B, -AWQ, -FP8).
  [/^qwen2(?:\.5)?-?vl(?:-|$)/, { image: true, video: true }],
  // QVQ visual reasoning models.
  [/^qvq-/, { image: true }],

  // Qwen coder / text models: text-only
  [/^qwen3-coder-/, {}],
  // Qwen3.6-35B-A3B (local quant variants) — image + video
  [/^qwen3\.6-35b/, { image: true, video: true }],
  [/^qwen/, {}],

  // -------------------
  // DeepSeek — text-only, except explicit vision variants and the official
  // API's `deepseek-flash` alias (served by multimodal V4.1 Flash). The
  // DashScope `deepseek-v4.1-flash` ids stay text-only.
  // (QwenLM/qwen-code#10270)
  // -------------------
  [/^deepseek-.*vision/, { image: true }],
  [/^deepseek-flash$/, { image: true }],
  [/^deepseek/, {}],

  // -------------------
  // Zhipu GLM — v-suffix ids are vision models; others are text-only
  // (QwenLM/qwen-code#10270)
  // -------------------
  [/^glm-[0-9.]+v/, { image: true }],
  // glm-5.3-flash natively integrates vision input (no v suffix)
  [/^glm-5\.3-flash/, { image: true }],
  [/^glm-5(?:-|$)/, {}],
  [/^glm-/, {}],

  // -------------------
  // MiniMax — M3 and M4 support image + video input; older models default to text-only
  // -------------------
  [/^minimax-m[34]/i, { image: true, video: true }],
  [/^minimax-/, {}],

  // -------------------
  // Moonshot / Kimi
  // -------------------
  // Kimi Code exposes the K3 generation without the `kimi-` prefix, so the
  // prefix is optional here too. Its 256K variant accepts images but not
  // video, so it is named ahead of the video-capable row.
  [/^(?:kimi-)?k3-256k/, { image: true }],
  [/^(?:kimi-)?k3/, { image: true, video: true }],
  [/^kimi-k2\./, { image: true, video: true }],
  [/^kimi-/, {}],

  // -------------------
  // ByteDance Doubao — Seed-series and *-vision / *-vl models accept image
  // input; other Doubao models (pro / lite / text) are text-only.
  // (QwenLM/qwen-code#4876)
  // -------------------
  // seedance (text→video) and seedream (text→image) are generation models with
  // text-only input — exclude them before the multimodal Seed chat series.
  [/^doubao-seed(ance|ream)/, {}],
  [/^doubao-seed/, { image: true }],
  [/^doubao-.*(vision|vl)/, { image: true }],
  [/^doubao/, {}],

  // -------------------
  // Other open-weight vision models, commonly served through Ollama, vLLM and
  // other OpenAI-compatible servers: Meta's Llama 3.2 Vision and Llama 4,
  // LLaVA, Mistral's Pixtral and Small 3.1 / 3.2, and Google's Gemma 3 and
  // Gemma 4 all accept images. Gemma 3 1B and 270M are text-only.
  // -------------------
  [/^llama-?3\.2-(?:\d+b-)?vision/, { image: true }],
  [/^llama-?4(?:-|$)/, { image: true }],
  [/^llava/, { image: true }],
  [/^pixtral/, { image: true }],
  [/^mistral-small-?3\.[12](?:-|$)/, { image: true }],
  [/^gemma-?3(?!-(?:1b|270m))(?:-|$)/, { image: true }],
  [/^gemma-?4(?:-|$)/, { image: true }],
];

/**
 * Return the default input modalities for a model based on its name.
 *
 * Uses the same normalize-then-regex pattern as {@link tokenLimit}, merged
 * with the models.dev catalog entry. PDF stays explicit because it selects a
 * different file-reading path; other catalog modalities can extend a known
 * family. A model neither source knows stays text-only (empty object) to avoid
 * sending unsupported media types that would cause unrecoverable API errors.
 */
export function defaultModalities(model: string): InputModalities {
  const norm = normalize(model);
  const fromCatalog = { ...lookupModelCatalog(norm)?.modalities };
  delete fromCatalog.pdf;
  // normalize() drops Ollama's size tag, so `gemma3:1b` (text-only) would
  // otherwise read as the vision sizes of `gemma3`.
  if (/(?:^|[/:])gemma-?3:1b(?:-|$)/i.test(model.trim())) {
    return fromCatalog;
  }
  // Ollama's Gemma 4 E-size tags (`gemma4:e4b`) are not size tags to
  // normalize(), which keeps only `e4b`, so the family row never sees them.
  if (/(?:^|[/:])gemma-?4:e\d+b(?:-|$)/i.test(model.trim())) {
    return { ...fromCatalog, image: true };
  }
  for (const [regex, modalities] of MODALITY_PATTERNS) {
    if (regex.test(norm)) {
      return { ...fromCatalog, ...modalities };
    }
  }
  return fromCatalog;
}

/** Return a new object only when the capability supplies a missing image flag. */
export function withVisionCapability(
  modalities: InputModalities | undefined,
  vision: boolean | undefined,
): InputModalities | undefined {
  return vision === true && modalities?.image === undefined
    ? { ...modalities, image: true }
    : modalities;
}

/**
 * True for wire model ids in the qwen family: any `qwen*` id plus
 * `coder-model`, the QWEN_OAUTH default (DEFAULT_QWEN_MODEL in
 * config/models.ts, aliased to a Qwen 3.6 Plus hybrid), which doesn't
 * start with `qwen` but is the most common hybrid-thinking model for
 * first-time users. Shared by the pipeline's disable/tool-choice gates
 * and the DashScope provider's effort mapping so the family fact lives
 * in one place.
 */
export function isQwenFamilyWireModel(model: string | undefined): boolean {
  if (!model) {
    return false;
  }
  const normalized = model.toLowerCase();
  return normalized.startsWith('qwen') || normalized === 'coder-model';
}

/**
 * Qwen families beyond the legacy qwen3.8-max prefix that speak the same
 * tiered `reasoning_effort` contract: the invitation-only latest-series
 * previews and the qwen4 family. Shared by the wire gate and the CLI
 * controls fallback so the family fact lives in one place. The `qwen4`
 * prefix is intentionally unanchored (maintainer directive): every current
 * and future qwen4 variant takes the tiered contract.
 */
export function isTieredEffortQwenPrefix(model: string | undefined): boolean {
  if (!model) {
    return false;
  }
  const normalized = reasoningModelName(model).toLowerCase();
  return (
    normalized.startsWith('qwen-latest-series-invite-') ||
    normalized.startsWith('qwen4')
  );
}

// Keep toggle-only models and unverified 3.8 aliases exact. A provider
// starting with "qwen" must not select a protocol for an unrelated model.
export function qwenReasoningModelId(model: string): string {
  if (!model.includes('/')) return model;
  const name = reasoningModelName(model);
  return name === 'qwen3.8-max' ||
    name === 'qwen3.8-flash' ||
    isTieredEffortQwenPrefix(name)
    ? name
    : '';
}

export function isQwenReasoningModel(model: string): boolean {
  // Keep the existing family gate for e.g. qwen/qwen3.7-plus without
  // granting a toggle-only manifest entry to an unverified route.
  return isQwenFamilyWireModel(
    isQwenFamilyWireModel(model)
      ? reasoningModelName(model)
      : qwenReasoningModelId(model),
  );
}

/**
 * Qwen4 models that use the Qwen4 native three-tier effort ladder
 * (`low`, `high`, `xhigh`, default `high`) instead of the legacy
 * `qwen3.8-max` ladder (`low`, `medium`, `xhigh`, default `xhigh`).
 * Shared by the CLI manifest fallback and the default OpenAI-compatible
 * provider clamp so both surfaces stay aligned.
 */
export function isQwen4NativeEffortModel(model: string | undefined): boolean {
  if (!model) {
    return false;
  }
  const normalized = reasoningModelName(model).toLowerCase();
  return (
    normalized.startsWith('qwen4-max') || normalized.startsWith('qwen4-35b')
  );
}

/**
 * A configured Qwen reasoning protocol takes precedence over the legacy
 * qwen3.8-max/flash family fallback. Other providers use independent wire
 * rules.
 */
export function isTieredEffortWireModel(
  model: string | undefined,
  configuredReasoning?: unknown,
): boolean {
  if (!model) {
    return false;
  }
  const reasoning = parseModelReasoningCapabilities(configuredReasoning);
  if (reasoning) {
    return (
      isQwenReasoningModel(model) &&
      !reasoning.toggleOnly &&
      reasoning.disableField === 'reasoning_effort'
    );
  }
  const normalized = qwenReasoningModelId(model).toLowerCase();
  return (
    normalized.startsWith('qwen3.8-max') ||
    normalized.startsWith('qwen3.8-flash') ||
    isTieredEffortQwenPrefix(normalized)
  );
}
