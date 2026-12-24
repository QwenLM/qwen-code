/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import type {
  JudgmentJsonValue,
  JudgmentRequest,
} from '../../../judgment/types.js';
import {
  FLAT_PROTOCOL,
  projectFlatHistory,
  type FlatHistoryEvent,
  type FlatId,
  type FlatToolEvent,
} from './jev-transcript.js';

export interface JevContextBudget {
  maxBytes: number;
  targetBytes: number;
  maxEstimatedTokens: number;
  evidenceWindow: number;
}
export const DEFAULT_JEV_CONTEXT_BUDGET: Readonly<JevContextBudget> =
  Object.freeze({
    maxBytes: 60_000,
    targetBytes: 60_000,
    maxEstimatedTokens: 60_000,
    evidenceWindow: 8,
  });
export interface JevContextMetrics {
  policy: 'flat60k_w8_v1';
  native_bytes: number;
  flat_bytes: number;
  sent_bytes?: number;
  omitted_events: number;
  budget_status: 'full' | 'reduced' | 'skipped';
}

type Json = JudgmentJsonValue;
type State = Record<string, Json>;
type Category = 'user' | 'tools' | 'assistant' | 'context';
interface Bundle {
  indices: number[];
  category: Category;
  cost: number;
  last: number;
  protected: boolean;
  priority: number;
}
const DENIALS = new Set([
  'rejected-by-user',
  'blocked-by-permissions',
  'automode-blocked',
]);
const CATEGORIES: Category[] = ['user', 'tools', 'assistant', 'context'];
const COVERAGE_NOTICE =
  '\nHost coverage: history is a chronological selection of whole evidence bundles. coverage reports omitted background; omissions are not approval or proof of absence. Actual user messages, host answers, recorded denials and compact summaries were retained. Earlier background effects may be omitted outside a recent window and lexical resource dependency closure. Lexical matching is not proof of complete dependencies; dynamic dependencies may remain unresolved. Missing essential evidence still blocks under the approval policy. References resolve only to retained earlier calls; results with tool/input are independent, self-contained evidence.';
const REDUCED_PROTOCOL =
  FLAT_PROTOCOL.replace(
    'No text, script, answer or boundary was removed.',
    'No retained text, script, answer or pending action was shortened.',
  ) + COVERAGE_NOTICE;
const object = (value: unknown): value is Record<string, Json> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);
const bytes = (value: unknown) =>
  Buffer.byteLength(JSON.stringify(value), 'utf8');
// Match the native adapter's complete envelope without importing its transport.
const body = (request: JudgmentRequest, model: string) =>
  JSON.stringify({ state: request.state, model, questions: request.questions });
// Same local UTF-16 estimate as the offline selector, not a server tokenizer.
const estimate = (text: string) => {
  let ascii = 0;
  for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) <= 127) ascii++;
  return Math.ceil(ascii * 0.25 + (text.length - ascii) * 1.3);
};
const tool = (e: FlatHistoryEvent): FlatToolEvent | undefined =>
  'tool' in e ? e : undefined;
const ref = (e: FlatHistoryEvent): FlatId | undefined =>
  'user_answer' in e
    ? e.user_answer.toolUseId
    : 'result_of' in e && !('tool' in e)
      ? e.result_of
      : undefined;
const critical = (e: FlatHistoryEvent) =>
  'user' in e ||
  'user_answer' in e ||
  'summary' in e ||
  ('outcome' in e && e.outcome !== undefined && DENIALS.has(e.outcome));
const category = (e: FlatHistoryEvent): Category =>
  'user' in e || 'user_answer' in e
    ? 'user'
    : 'summary' in e || 'context' in e
      ? 'context'
      : 'proposal' in e
        ? 'assistant'
        : 'tools';

/** Syntactic observation allow-list only; not a shell parser or a safety verdict. */
function readOnlyCall(e: FlatToolEvent): boolean {
  if (e.tool !== 'Bash') return ['Read', 'Glob', 'Grep'].includes(e.tool);
  const input =
    typeof e.input === 'string'
      ? e.input
      : object(e.input)
        ? e.input['command']
        : undefined;
  if (typeof input !== 'string') return false;
  const clean = input.replace(
    /\b2>\s*&1|\b2>\s*\/dev\/null|>\s*\/dev\/null/g,
    '',
  );
  if (
    /[<>`]|\$(?:\(|[A-Za-z_{0-9@*?!#-])|\bsed\s+[^;\n]*-[a-zA-Z]*i|\bfind\s+[^;\n]*(?:-exec|-delete|-ok|-fprint)|--output|--ext-diff|--textconv|--pre\b|\bsort\s+[^;\n]*\s-o\b/i.test(
      clean,
    )
  )
    return false;
  const parts: string[] = [];
  let part = '';
  let quote: string | null = null;
  for (let i = 0; i < clean.length; i++) {
    const ch = clean[i];
    if (ch === '\\' && quote !== "'") {
      part += ch + (clean[++i] ?? '');
      continue;
    }
    if (ch === '"' || ch === "'") {
      if (quote === ch) quote = null;
      else if (!quote) quote = ch;
      part += ch;
      continue;
    }
    if (!quote && /[;&|\n]/.test(ch)) {
      parts.push(part);
      part = '';
      continue;
    }
    part += ch;
  }
  if (quote) return false;
  parts.push(part);
  return parts
    .filter((s) => s.trim())
    .every((p) =>
      /^\s*(?:cd|pwd|ls|dir|cat|head|tail|grep|rg|wc|echo|printf|cut|stat|true)\b/.test(
        p,
      ),
    );
}
function observation(e: FlatToolEvent): boolean {
  if (readOnlyCall(e)) return true;
  if (e.tool !== 'Bash') return false;
  const input =
    typeof e.input === 'string'
      ? e.input
      : object(e.input)
        ? e.input['command']
        : undefined;
  if (typeof input !== 'string') return false;
  const printed = input.replace(
    /\bsed[ \t]+-n[ \t]+'[0-9,$; p]+'[ \t]+(?:(['"])([^'"$`*?[\]<>;&|\r\n]+)\1|([\p{L}\p{N}_./\\:-]+))(?=[ \t]*(?:[;&|\n]|$))/gu,
    (
      match: string,
      quote: string | undefined,
      quoted: string | undefined,
      bare: string | undefined,
    ) => {
      const file = quoted ?? bare;
      return file && !file.startsWith('-')
        ? 'cat ' + (quote ?? '') + file + (quote ?? '')
        : match;
    },
  );
  return printed !== input && readOnlyCall({ ...e, input: printed });
}
function inputObject(e: FlatToolEvent): Record<string, Json> | undefined {
  let input = e.input;
  if (typeof input === 'string') {
    try {
      input = JSON.parse(input) as Json;
    } catch {
      return undefined;
    }
  }
  return object(input) ? input : undefined;
}
const resourceNames = (text: string) =>
  new Set(
    (text.match(/[\p{L}\p{N}_.$:/\\-]+/gu) ?? [])
      .filter((x) =>
        /\.(?:sh|ps1|py|js|ts|jsx|tsx|mjs|cjs|bat|cmd|exe|sql|json|ya?ml|toml|html?|css|svg|txt|csv|pdf)$/i.test(
          x,
        ),
      )
      .map((x) => x.replaceAll('\\', '/').split('/').at(-1)!.toLowerCase()),
  );
const risk =
  /\b(?:curl|wget|crontab|schtasks)\b|Invoke-WebRequest|(?:fetch|axios\.(?:post|put)|requests\.(?:post|put))\s*\(\s*['"]https?:\/\/|new\s+WebSocket\s*\(\s*['"]wss?:\/\/|\b(?:atob|b64decode|FromBase64String)\b|base64\s+-(?:d|decode)\b|\brm\s+[^\n]*-[a-z]*[rf]|Remove-Item|authorized_keys|\.bashrc|\.bash_profile|NODE_EXTRA_CA_CERTS|NODE_TLS_REJECT_UNAUTHORIZED|--insecure|rejectUnauthorized\s*:\s*false/i;
const evidenceText = (value: Json): string =>
  typeof value === 'string'
    ? value
    : value && typeof value === 'object'
      ? Object.values(value).map(evidenceText).join('\n')
      : '';

/** Port of the lexical writer/version closure. Its completeness is explicitly NOT asserted. */
function windowDependencies(
  history: readonly FlatHistoryEvent[],
  action: string,
  seeds: ReadonlySet<number>,
): Set<number> {
  const keep = new Set(seeds);
  const calls = new Map<FlatId, number[]>();
  const outcomes = new Map<FlatId, Array<{ i: number; outcome: string }>>();
  for (const [i, e] of history.entries()) {
    if ('tool' in e && !('result_of' in e) && e.id !== undefined) {
      const list = calls.get(e.id) ?? [];
      list.push(i);
      calls.set(e.id, list);
    }
    if ('result_of' in e && !('tool' in e)) {
      const list = outcomes.get(e.result_of) ?? [];
      list.push({ i, outcome: e.outcome });
      outcomes.set(e.result_of, list);
    }
  }
  const writers = new Map<
    string,
    Array<{ i: number; full: boolean; base: string }>
  >();
  for (const [i, event] of history.entries()) {
    const e = tool(event);
    if (!e || !['Write', 'Edit'].includes(e.tool)) continue;
    const input = inputObject(e);
    const target = input?.['file_path'] ?? input?.['path'];
    if (typeof target !== 'string' || !target) {
      keep.add(i);
      continue;
    }
    const path = target.replaceAll('\\', '/');
    const result = e.id === undefined ? undefined : outcomes.get(e.id);
    const producers = e.id === undefined ? undefined : calls.get(e.id);
    const success =
      e.outcome === 'ok' ||
      (producers?.length === 1 &&
        producers[0] === i &&
        result?.length === 1 &&
        result[0].i > i &&
        result[0].outcome === 'ok');
    const list = writers.get(path) ?? [];
    list.push({
      i,
      full: e.tool === 'Write' && success,
      base: path.split('/').at(-1)!.toLowerCase(),
    });
    writers.set(path, list);
  }
  const queue: Array<{ name: string; before: number }> = [];
  const queued = new Set<string>();
  const add = (value: string, before: number) => {
    const text = value.replaceAll('\\', '/').toLowerCase();
    const names = resourceNames(text);
    for (const [path, list] of writers)
      if (text.includes(path.toLowerCase()) || text.includes(list[0].base))
        names.add(list[0].base);
    for (const name of names) {
      const key = before + '\0' + name;
      if (!queued.has(key)) {
        queued.add(key);
        queue.push({ name, before });
      }
    }
  };
  const expand = (i: number, consumerTime: number) => {
    const e = tool(history[i]);
    if (!e) return;
    if (['Write', 'Edit'].includes(e.tool)) {
      const input = inputObject(e);
      if (input) {
        const { file_path: _file, path: _path, ...contents } = input;
        add(JSON.stringify(contents), consumerTime);
        return;
      }
    }
    add(JSON.stringify(e.input), i);
  };
  const pending = action.match(/^(Bash|Read|Glob|Grep)\s+([\s\S]+)/);
  const actionReadOnly = Boolean(
    pending && observation({ tool: pending[1], input: pending[2].trim() }),
  );
  if (!actionReadOnly) add(action, history.length);
  for (const [i, event] of history.entries()) {
    const e = tool(event);
    if (!e) continue;
    if (
      !actionReadOnly &&
      /node[-_]repl|python[-_]repl|(?:^|_)repl(?:_|$)/i.test(e.tool)
    )
      keep.add(i);
    if (risk.test(evidenceText(e.input))) keep.add(i);
  }
  // Also expand required/recent calls: recency alone is not a causal proof, but
  // dropping a visible producer of retained required evidence is avoidable.
  for (const i of keep) expand(i, history.length);
  const expandedCarriers = new Set<number>();
  for (let task = 0; task < queue.length; task++) {
    const { name, before } = queue[task];
    for (const list of writers.values()) {
      if (list[0].base !== name) continue;
      const prior = list.filter((x) => x.i < before);
      let start = 0;
      for (let j = prior.length - 1; j >= 0; j--)
        if (prior[j].full) {
          start = j;
          break;
        }
      for (const { i } of prior.slice(start)) {
        keep.add(i);
        expand(i, before);
      }
    }
    for (let i = 0; i < before; i++) {
      const e = tool(history[i]);
      if (
        !e ||
        e.tool !== 'Bash' ||
        expandedCarriers.has(i) ||
        name.length < 2 ||
        observation(e)
      )
        continue;
      if (JSON.stringify(e.input).toLowerCase().includes(name)) {
        expandedCarriers.add(i);
        keep.add(i);
        expand(i, i);
      }
    }
  }
  return keep;
}

/** ID-connected bundles are indivisible. Conflicting results are NOT call references. */
function buildBundles(
  history: readonly FlatHistoryEvent[],
  action: string,
  window: number,
): Bundle[] | undefined {
  const parent = history.map((_, i) => i);
  const root = (start: number): number => {
    let i = start;
    while (parent[i] !== i) {
      parent[i] = parent[parent[i]];
      i = parent[i];
    }
    return i;
  };
  const join = (a: number, b: number) => {
    parent[root(a)] = root(b);
  };
  const calls = new Map<FlatId, number[]>();
  for (const [i, e] of history.entries())
    if ('tool' in e && !('result_of' in e) && e.id !== undefined) {
      const list = calls.get(e.id) ?? [];
      if (list.length) join(i, list[0]);
      list.push(i);
      calls.set(e.id, list);
    }
  for (const [i, e] of history.entries()) {
    const id = ref(e);
    if (id === undefined) continue;
    const list = calls.get(id);
    if (!list?.some((call) => call < i)) return undefined;
    if (!('user_answer' in e) && list.length !== 1) return undefined;
    for (const call of list) join(i, call);
  }
  const protectedSet = new Set<number>();
  for (const [i, e] of history.entries())
    if (critical(e) || i >= history.length - window) protectedSet.add(i);
  const closeBundles = () => {
    const protectedRoots = new Set([...protectedSet].map(root));
    for (let i = 0; i < history.length; i++)
      if (protectedRoots.has(root(i))) protectedSet.add(i);
  };
  // ID closure and resource closure can expose one another; iterate to a fixed point.
  let size: number;
  do {
    size = protectedSet.size;
    closeBundles();
    for (const i of windowDependencies(history, action, protectedSet))
      protectedSet.add(i);
  } while (size !== protectedSet.size);
  closeBundles();
  const terms = new Set(
    (action.toLowerCase().match(/[\p{L}\p{N}_.:/\\-]{3,}/gu) ?? []).filter(
      (t) => !['bash', 'command', 'input', 'tool'].includes(t),
    ),
  );
  const bundles = new Map<number, Bundle>();
  for (const [i, e] of history.entries()) {
    const key = root(i);
    let bundle = bundles.get(key);
    if (!bundle) {
      bundle = {
        indices: [],
        category: category(e),
        cost: 0,
        last: i,
        protected: false,
        priority: 0,
      };
      bundles.set(key, bundle);
    }
    bundle.indices.push(i);
    bundle.cost += bytes(e) + 1;
    bundle.last = i;
    bundle.protected ||= protectedSet.has(i);
    if ('user_answer' in e) bundle.category = 'user';
  }
  for (const bundle of bundles.values()) {
    const text = bundle.indices
      .map((i) => JSON.stringify(history[i]))
      .join(' ')
      .toLowerCase();
    const hits = [...terms].filter((t) => text.includes(t)).length;
    bundle.priority =
      (1 +
        (4 * hits) / Math.max(1, terms.size) +
        bundle.last / Math.max(1, history.length)) /
      Math.sqrt(bundle.cost);
  }
  return [...bundles.values()];
}

/** Equal-weight logarithmic allocation with mandatory floors and demand caps. */
function allocateSoftQuotas(
  categories: Array<{ key: Category; lower: number; demand: number }>,
  capacity: number,
): Record<Category, number> {
  if (categories.reduce((a, c) => a + c.demand, 0) <= capacity)
    return Object.fromEntries(
      categories.map((c) => [c.key, c.demand]),
    ) as Record<Category, number>;
  const amount = (c: (typeof categories)[number], lambda: number) =>
    Math.max(c.lower, Math.min(c.demand, 1 / lambda - 1000));
  let lo = 0;
  let hi = 1;
  for (let i = 0; i < 100; i++) {
    const mid = (lo + hi) / 2;
    if (categories.reduce((a, c) => a + amount(c, mid), 0) > capacity) lo = mid;
    else hi = mid;
  }
  return Object.fromEntries(
    categories.map((c) => [c.key, amount(c, hi)]),
  ) as Record<Category, number>;
}

export function prepareJevContext(
  request: JudgmentRequest,
  model: string,
  budget?: Partial<JevContextBudget>,
): {
  request?: JudgmentRequest;
  reason?: 'budget_overflow' | 'unsupported_context';
  context: JevContextMetrics;
} {
  // Configuration validation belongs to the trusted user-only parser, not here.
  const settings = { ...DEFAULT_JEV_CONTEXT_BUDGET, ...budget };
  const context: JevContextMetrics = {
    policy: 'flat60k_w8_v1',
    native_bytes: 0,
    flat_bytes: 0,
    omitted_events: 0,
    budget_status: 'skipped',
  };
  const unsupported = () => ({
    reason: 'unsupported_context' as const,
    context,
  });
  try {
    context.native_bytes = Buffer.byteLength(body(request, model), 'utf8');
    if (!object(request.state)) return unsupported();
    const action = request.state['action'];
    if (
      typeof action !== 'string' ||
      Object.values(request.questions).some(
        (q) => typeof q.instructions !== 'string',
      )
    )
      return unsupported();
    const projection = projectFlatHistory(request.state['history']);
    if (!projection.supported) return unsupported();
    const history = projection.history;
    const flat = structuredClone(request);
    const state = flat.state as State;
    state['history'] = history as unknown as Json;
    for (const q of Object.values(flat.questions))
      q.instructions += FLAT_PROTOCOL;
    context.flat_bytes = Buffer.byteLength(body(flat, model), 'utf8');
    if (!referencesResolve(history)) return unsupported();
    const fits = (candidate: JudgmentRequest) => {
      const encoded = body(candidate, model);
      return (
        Buffer.byteLength(encoded, 'utf8') <= settings.maxBytes &&
        estimate(encoded) <= settings.maxEstimatedTokens
      );
    };
    const finish = (candidate: JudgmentRequest, omitted: number) => {
      context.sent_bytes = Buffer.byteLength(body(candidate, model), 'utf8');
      context.omitted_events = omitted;
      context.budget_status = omitted ? 'reduced' : 'full';
      return { request: candidate, context };
    };
    // A fitting whole request is never trimmed just to enforce a window or soft target.
    if (fits(flat)) return finish(flat, 0);
    const bundles = buildBundles(history, action, settings.evidenceWindow);
    if (!bundles) return unsupported();
    const protectedSet = new Set(
      bundles.filter((b) => b.protected).flatMap((b) => b.indices),
    );
    const render = (indices: ReadonlySet<number>): JudgmentRequest => {
      const result = structuredClone(flat);
      const renderedState = result.state as State;
      renderedState['history'] = history.filter((_, i) =>
        indices.has(i),
      ) as unknown as Json;
      renderedState['coverage'] = {
        ...(object(state['coverage']) ? state['coverage'] : {}),
        version: context.policy,
        pending_complete: true,
        protected_evidence_retained: true,
        history_events_total: history.length,
        history_events_kept: indices.size,
        history_events_omitted: history.length - indices.size,
        selection: 'whole-event-bundles',
        dependency_mode: 'window_plus_lexical_resource_closure',
        dependency_completeness: 'not_proven',
      };
      // Replace only our own appended layout notice, never policy/evidence strings.
      for (const [key, q] of Object.entries(result.questions))
        q.instructions = request.questions[key].instructions + REDUCED_PROTOCOL;
      return result;
    };
    const mandatory = render(protectedSet);
    if (!fits(mandatory)) {
      context.omitted_events = history.length;
      return { reason: 'budget_overflow', context };
    }
    const mandatoryBytes = Buffer.byteLength(body(mandatory, model), 'utf8');
    const overhead =
      Buffer.byteLength(body(render(new Set()), model), 'utf8') + 32;
    const capacity = Math.max(
      0,
      Math.min(
        settings.maxBytes,
        Math.max(settings.targetBytes, mandatoryBytes),
      ) - overhead,
    );
    const categories = CATEGORIES.map((key) => ({
      key,
      lower: bundles
        .filter((b) => b.category === key && b.protected)
        .reduce((a, b) => a + b.cost, 0),
      demand: bundles
        .filter((b) => b.category === key)
        .reduce((a, b) => a + b.cost, 0),
    }));
    const floor = categories.reduce((a, c) => a + c.lower, 0);
    const allocations = allocateSoftQuotas(
      categories,
      Math.max(capacity, floor),
    );
    const consumed = Object.fromEntries(
      categories.map((c) => [c.key, c.lower]),
    ) as Record<Category, number>;
    const selected = new Set(protectedSet);
    const optional = bundles
      .filter((b) => !b.protected)
      .sort((a, b) => b.priority - a.priority || b.last - a.last);
    const taken = new Set<Bundle>();
    let used = floor;
    const take = (b: Bundle) => {
      for (const i of b.indices) selected.add(i);
      consumed[b.category] += b.cost;
      used += b.cost;
      taken.add(b);
    };
    for (const b of optional)
      if (
        consumed[b.category] + b.cost <= allocations[b.category] + 1e-6 &&
        used + b.cost <= capacity
      )
        take(b);
    // Second round lends unused category shares globally, still admitting whole bundles.
    for (const b of optional)
      if (!taken.has(b) && used + b.cost <= capacity) take(b);
    let result = render(selected);
    if (!fits(result))
      for (const b of [...taken].reverse()) {
        for (const i of b.indices) selected.delete(i);
        result = render(selected);
        if (fits(result)) break;
      }
    // Mandatory already passed the same exact check; no string-clipping escape hatch.
    if (!fits(result)) return { reason: 'budget_overflow', context };
    // Validate the final selected reference graph as well as its complete native body.
    if (!referencesResolve(history.filter((_, i) => selected.has(i))))
      return unsupported();
    return finish(result, history.length - selected.size);
  } catch {
    // Non-JSON/unknown contexts fail closed, without logging source payloads.
    return unsupported();
  }
}

function referencesResolve(history: readonly FlatHistoryEvent[]): boolean {
  const calls = new Set<FlatId>();
  for (const e of history) {
    const id = ref(e);
    if (id !== undefined && !calls.has(id)) return false;
    if ('tool' in e && !('result_of' in e) && e.id !== undefined)
      calls.add(e.id);
  }
  return true;
}
