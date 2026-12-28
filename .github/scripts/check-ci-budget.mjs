#!/usr/bin/env node
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

// Dependency-free: workflows use block mappings with two-space indentation.
// Reject unsupported headers instead of silently excluding them from the gate.
// Counted semantics and the accepted subset:
// docs/design/2026-12-27-ci-budget-matrix-legs.md.
function block(source, key) {
  const lines = source.replace(/\r\n?/g, '\n').split('\n');
  const start = lines.findIndex((line) => key.test(line));
  if (start < 0 || !/:\s*(?:#.*)?$/.test(lines[start])) {
    throw new Error('Expected block-style on/jobs mapping');
  }
  const end = lines.findIndex(
    (line, index) => index > start && /^\S/.test(line) && !line.startsWith('#'),
  );
  return lines.slice(start + 1, end < 0 ? undefined : end);
}

function indentOf(line) {
  let indent = 0;
  while (indent < line.length && line[indent] === ' ') indent++;
  if (line[indent] === '\t') {
    throw new Error('Tabs are not supported in workflow indentation');
  }
  return indent;
}

function isIgnorable(line) {
  const trimmed = line.trim();
  return !trimmed || trimmed.startsWith('#');
}

// A quote only opens a quoted scalar at a scalar boundary; an apostrophe inside
// a plain scalar (`label: don't`, `[foo-'bar, baz']`) is a literal character. A
// `-` is an ordinary character of a flow item, not a boundary: reading it as one
// quoted the rest of that item and counted two legs as one.
const SCALAR_BOUNDARY = new Set([',', '[', ']', '{', '}', ':']);

// Walks characters outside YAML single/double quotes. Returns false if a quote
// was left open, or the non-undefined return value of `visit(ch, i)`. Pass
// `state` to carry the quote state on to the next call, which is what a value
// spread over several lines needs: the quote is opened on an earlier line.
function scanUnquoted(text, visit, state = {}) {
  let inSingle = state.single ?? false;
  let inDouble = state.double ?? false;
  let inPlain = state.plain ?? false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inSingle) {
      if (ch === "'") {
        if (text[i + 1] === "'") i++;
        else inSingle = false;
      }
    } else if (inDouble) {
      if (ch === '\\') i++;
      else if (ch === '"') inDouble = false;
    } else if ((ch === "'" || ch === '"') && !inPlain) {
      if (ch === "'") inSingle = true;
      else inDouble = true;
    } else {
      if (SCALAR_BOUNDARY.has(ch)) inPlain = false;
      else if (ch !== ' ' && ch !== '\t') inPlain = true;
      const stop = visit(ch, i);
      if (stop !== undefined) return stop;
    }
  }
  Object.assign(state, { single: inSingle, double: inDouble, plain: inPlain });
  return inSingle || inDouble ? false : undefined;
}

function stripComment(value, state) {
  const cut = scanUnquoted(
    value,
    (ch, i) =>
      ch === '#' && (i === 0 || /\s/.test(value[i - 1])) ? i : undefined,
    state,
  );
  if (typeof cut === 'number' && state) {
    // A comment can only start outside a quote and ends the line's text, so no
    // quote or plain-scalar state carries over to the next line.
    Object.assign(state, { single: false, double: false, plain: false });
  }
  return (typeof cut === 'number' ? value.slice(0, cut) : value).trim();
}

// A double-quoted escape names the character it decodes to. Dropping the
// backslash instead collapses `"a\nb"` onto `anb`, so an exclude entry matches a
// leg GitHub still runs.
const DOUBLE_QUOTE_ESCAPES = {
  0: '\0',
  a: '\x07',
  b: '\b',
  t: '\t',
  n: '\n',
  v: '\v',
  f: '\f',
  r: '\r',
  e: '\x1b',
  ' ': ' ',
  '"': '"',
  '/': '/',
  '\\': '\\',
  N: '\u0085',
  _: '\u00a0',
  L: '\u2028',
  P: '\u2029',
};

function unescapeDoubleQuoted(body) {
  return body.replace(
    /\\(x[0-9a-fA-F]{2}|u[0-9a-fA-F]{4}|U[0-9a-fA-F]{8}|.)/g,
    (escape, code) => {
      // Only the sized alternatives name a codepoint. A bare `x`, `u` or `U`
      // came from the catch-all (`\x4G`), so it decodes to no character and is
      // an unsupported escape like any other.
      if (/^[xuU]/.test(code) && code.length > 1) {
        return String.fromCodePoint(parseInt(code.slice(1), 16));
      }
      if (!Object.hasOwn(DOUBLE_QUOTE_ESCAPES, code)) {
        throw new Error(`Unsupported YAML escape: ${escape}`);
      }
      return DOUBLE_QUOTE_ESCAPES[code];
    },
  );
}

// A quoted scalar is always a string, while an unquoted one carries the type
// YAML resolves it to, so `"1"` never matches the dimension item `1`. Keep the
// quoted form apart for every text that is not a plain word — numbers, `~`, the
// boolean and null spellings — rather than comparing the two as equal text.
// Over-tagging only leaves a leg counted; under-tagging would drop one.
function quotedScalar(text) {
  return /^(?:true|false|null|~)$/i.test(text) || !/^[A-Za-z]/.test(text)
    ? JSON.stringify(text)
    : text;
}

function unquote(value) {
  const trimmed = value.trim();
  // An anchor, alias or tag takes its value from elsewhere in the document, so
  // the text here does not decide the leg count.
  if (/^[&*!]/.test(trimmed)) {
    throw new Error(`Unsupported YAML node property in matrix: ${trimmed}`);
  }
  if (trimmed.length >= 2 && trimmed.startsWith("'") && trimmed.endsWith("'")) {
    return quotedScalar(trimmed.slice(1, -1).replace(/''/g, "'"));
  }
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    return quotedScalar(unescapeDoubleQuoted(trimmed.slice(1, -1)));
  }
  return trimmed;
}

function splitKeyValue(line) {
  const colon = scanUnquoted(line, (ch, i) =>
    ch === ':' && (i + 1 === line.length || /\s/.test(line[i + 1]))
      ? i
      : undefined,
  );
  if (typeof colon !== 'number') return null;
  const key = unquote(line.slice(0, colon));
  return key ? [key, line.slice(colon + 1).trim()] : null;
}

function isBlockScalarHeader(value) {
  return /^[|>][-+]?\d*$/.test(value);
}

function flowDelta(text) {
  let depth = 0;
  scanUnquoted(text, (ch) => {
    if (ch === '[' || ch === '{') depth++;
    else if (ch === ']' || ch === '}') depth--;
  });
  return depth;
}

function splitFlowItems(inner, context) {
  const items = [];
  let start = 0;
  let depth = 0;
  const status = scanUnquoted(inner, (ch, i) => {
    if (ch === '[' || ch === '{') depth++;
    else if (ch === ']' || ch === '}') {
      if (--depth < 0) throw new Error(`Malformed flow ${context}`);
    } else if (ch === ',' && depth === 0) {
      const part = inner.slice(start, i).trim();
      if (!part) throw new Error(`Empty item in flow ${context}`);
      items.push(part);
      start = i + 1;
    }
  });
  if (status === false || depth !== 0) {
    throw new Error(`Unterminated flow ${context}`);
  }
  const tail = inner.slice(start).trim();
  if (tail) items.push(tail);
  return items;
}

function parseFlowMapping(text) {
  if (!text.startsWith('{') || !text.endsWith('}')) {
    throw new Error('Malformed flow mapping in matrix');
  }
  const obj = Object.create(null);
  for (const part of splitFlowItems(text.slice(1, -1).trim(), 'mapping')) {
    const kv = splitKeyValue(part);
    if (!kv) throw new Error(`Malformed flow mapping entry: ${part}`);
    obj[kv[0]] = entryValue(kv[1]);
  }
  return obj;
}

function parseFlowSequence(text) {
  if (!text.startsWith('[') || !text.endsWith(']')) {
    throw new Error('Malformed flow sequence in matrix');
  }
  const inner = text.slice(1, -1).trim();
  if (!inner) return [];
  return splitFlowItems(inner, 'sequence').map((item) =>
    item.startsWith('{') ? parseFlowMapping(item) : unquote(item),
  );
}

// Mapping entry values must be plain scalars. A block scalar or a flow
// collection cannot be folded or compared faithfully here, so reject it instead
// of counting legs the workflow will not run.
function entryValue(value) {
  if (isBlockScalarHeader(value) || /^[{[]/.test(value)) {
    throw new Error(`Unsupported nested matrix value: ${value}`);
  }
  return unquote(value);
}

function parseMappingLines(lines, expectedIndent, key, seed) {
  const obj = Object.create(null);
  if (seed) obj[seed[0]] = entryValue(seed[1]);
  for (const line of lines) {
    const indent = indentOf(line);
    if (indent !== expectedIndent) {
      throw new Error(`Unexpected indentation in matrix '${key}'`);
    }
    const kv = splitKeyValue(stripComment(line.slice(indent)));
    if (!kv) throw new Error(`Expected mapping entry in matrix '${key}'`);
    obj[kv[0]] = entryValue(kv[1]);
  }
  return obj;
}

function parseBlockSequence(lines, key) {
  const first = lines.findIndex((line) => !isIgnorable(line));
  if (first < 0) throw new Error(`Empty matrix sequence for '${key}'`);
  const itemIndent = indentOf(lines[first]);
  const rawItems = [];
  for (let i = first; i < lines.length; i++) {
    const line = lines[i];
    if (isIgnorable(line)) continue;
    const indent = indentOf(line);
    if (indent < itemIndent) {
      throw new Error(`Unexpected indentation in matrix '${key}'`);
    }
    if (indent === itemIndent) {
      if (!/^-(?:\s|$)/.test(line.slice(indent))) {
        throw new Error(`Expected sequence item in matrix '${key}'`);
      }
      rawItems.push([line]);
    } else {
      rawItems[rawItems.length - 1].push(line);
    }
  }
  return rawItems.map((itemLines) => {
    const firstRest = itemLines[0].slice(itemIndent + 1);
    const head = stripComment(firstRest);
    const tail = itemLines.slice(1);
    if (head.startsWith('{')) {
      return parseFlowMapping(
        [head, ...tail.map((line) => stripComment(line))]
          .filter(Boolean)
          .join(' '),
      );
    }
    if (head) {
      const firstKv = splitKeyValue(head);
      if (!firstKv) {
        // `- |` would be stored as the literal `|`, so an exclude on the empty
        // string it really is never matches and one leg too many is counted.
        if (isBlockScalarHeader(head)) {
          throw new Error(`Unsupported block scalar in matrix '${key}'`);
        }
        if (tail.length) {
          throw new Error(`Unsupported multiline scalar in matrix '${key}'`);
        }
        return unquote(head);
      }
      const entryIndent =
        itemIndent + 1 + (firstRest.length - firstRest.trimStart().length);
      return parseMappingLines(tail, entryIndent, key, firstKv);
    }
    if (!tail.length) return '';
    const childIndent = indentOf(tail[0]);
    const firstChild = stripComment(tail[0].slice(childIndent));
    if (firstChild.startsWith('{')) {
      return parseFlowMapping(
        tail
          .map((line) => stripComment(line))
          .filter(Boolean)
          .join(' '),
      );
    }
    if (!splitKeyValue(firstChild)) {
      if (tail.length > 1) {
        throw new Error(`Unsupported multiline item in matrix '${key}'`);
      }
      return unquote(firstChild);
    }
    return parseMappingLines(tail, childIndent, key, null);
  });
}

function parseMatrixEntry(key, rawValue, valueLines) {
  const value = stripComment(rawValue);
  if (isBlockScalarHeader(value)) {
    if (valueLines.some((line) => line.includes('${{'))) {
      return { dynamic: true };
    }
    throw new Error(`Unsupported block scalar in matrix '${key}'`);
  }
  if (value.startsWith('[')) {
    // A quoted scalar can span lines, so the quote state has to carry across
    // them: stripping each line on its own reads a `#` inside that scalar as a
    // comment, drops the rest of the sequence, and counts two legs as one.
    const state = {};
    const joined = [rawValue, ...valueLines]
      .map((line) => stripComment(line, state))
      .filter(Boolean)
      .join(' ');
    return { dynamic: false, items: parseFlowSequence(joined) };
  }
  if (value.includes('${{')) return { dynamic: true };
  if (!value) {
    return { dynamic: false, items: parseBlockSequence(valueLines, key) };
  }
  throw new Error(`Unsupported matrix value for '${key}'`);
}

function hasExpression(value) {
  if (typeof value === 'string') return value.includes('${{');
  if (typeof value === 'object' && value !== null) {
    return Object.values(value).some(hasExpression);
  }
  return false;
}

function countMatrixLegs(inlineRaw, bodyLines) {
  const inline = stripComment(inlineRaw);
  if (inline) {
    if (
      inline.includes('${{') ||
      (isBlockScalarHeader(inline) &&
        bodyLines.some((line) => line.includes('${{')))
    ) {
      return null;
    }
    throw new Error('Expected block-style matrix');
  }
  const first = bodyLines.findIndex((line) => !isIgnorable(line));
  if (first < 0) throw new Error('Empty matrix');
  const keyIndent = indentOf(bodyLines[first]);
  const entries = new Map();
  let current = null;
  let pendingFlow = 0;
  const flush = () => {
    if (!current) return;
    entries.set(
      current.key,
      parseMatrixEntry(current.key, current.val, current.lines),
    );
  };
  for (let i = first; i < bodyLines.length; i++) {
    const line = bodyLines[i];
    // Inside an open flow value a line starting with `#` is text of the quoted
    // scalar, not a comment: dropping it loses an item and under-counts.
    if (pendingFlow === 0 && isIgnorable(line)) continue;
    if (pendingFlow > 0) {
      current.lines.push(line);
      pendingFlow += flowDelta(stripComment(line));
      continue;
    }
    const indent = indentOf(line);
    if (indent < keyIndent) throw new Error('Unexpected indentation in matrix');
    if (indent === keyIndent) {
      const rest = line.slice(indent);
      if (
        /^-(?:\s|$)/.test(rest) &&
        current !== null &&
        !stripComment(current.val)
      ) {
        current.lines.push(line);
        continue;
      }
      flush();
      const kv = splitKeyValue(rest);
      if (!kv) throw new Error('Expected block-style matrix entry');
      if (entries.has(kv[0])) throw new Error(`Duplicate matrix key: ${kv[0]}`);
      current = { key: kv[0], val: kv[1], lines: [] };
      const cleaned = stripComment(kv[1]);
      pendingFlow = cleaned.startsWith('[') ? flowDelta(cleaned) : 0;
    } else {
      current.lines.push(line);
    }
  }
  flush();

  for (const entry of entries.values()) {
    if (entry.dynamic) return null;
  }

  const dimKeys = [...entries.keys()].filter(
    (key) => key !== 'include' && key !== 'exclude',
  );
  const excludeEntry = entries.get('exclude');
  const includeEntry = entries.get('include');
  // An expression inside a dimension item leaves both the expanded leg count
  // and any exclude/include matching to the runner.
  if (dimKeys.some((key) => entries.get(key).items.some(hasExpression))) {
    return null;
  }
  // A guard on the parser's own expansion, not a GitHub limit: GitHub refuses a
  // matrix this large long before it runs, so a count past it means the text was
  // misread rather than budgeted.
  const maxExpanded = 10000;
  const capped = (legs) => {
    if (legs > maxExpanded) {
      throw new Error(`Matrix exceeds static expansion limit (${maxExpanded})`);
    }
    return legs;
  };
  if (!excludeEntry && !includeEntry) {
    return capped(
      dimKeys.reduce((prod, key) => prod * entries.get(key).items.length, 1),
    );
  }

  let combos = dimKeys.length ? [Object.create(null)] : [];
  for (const key of dimKeys) {
    const values = entries.get(key).items;
    capped(combos.length * values.length);
    combos = combos.flatMap((combo) =>
      values.map((value) =>
        Object.assign(Object.create(null), combo, { [key]: value }),
      ),
    );
  }

  if (excludeEntry) {
    for (const ex of excludeEntry.items) {
      if (typeof ex !== 'object' || ex === null) {
        throw new Error('Expected mapping in matrix exclude');
      }
      const pairs = Object.entries(ex);
      if (!pairs.length) throw new Error('Empty mapping in matrix exclude');
      // An expression in a key can resolve to a dimension name, so the match is
      // as undecidable here as an expression in a value.
      if (
        dimKeys.length &&
        pairs.some(([k, v]) => hasExpression(k) || hasExpression(v))
      ) {
        return null;
      }
      combos = combos.filter(
        (combo) => !pairs.every(([k, v]) => combo[k] === v),
      );
    }
  }

  let added = 0;
  if (includeEntry) {
    const dimKeySet = new Set(dimKeys);
    for (const inc of includeEntry.items) {
      if (typeof inc !== 'object' || inc === null) {
        throw new Error('Expected mapping in matrix include');
      }
      const pairs = Object.entries(inc);
      if (!pairs.length) throw new Error('Empty mapping in matrix include');
      const matchPairs = dimKeySet.size
        ? pairs.filter(([k]) => dimKeySet.has(k))
        : pairs;
      // Without dimension keys every include entry adds a leg, so an expression
      // in any of its values decides the expanded count. An expression in a key
      // decides it either way, because the runner can resolve it to a dimension
      // name; a non-dimension value never takes part in matching.
      if (
        pairs.some(([k]) => hasExpression(k)) ||
        matchPairs.some(([, v]) => hasExpression(v))
      ) {
        return null;
      }
      const matched = combos.some((combo) =>
        matchPairs.every(([k, v]) => combo[k] === v),
      );
      if (!matched) added++;
    }
  }

  return capped(combos.length + added);
}

function childBlock(lines, startIndex, parentIndent) {
  const result = [];
  for (let i = startIndex + 1; i < lines.length; i++) {
    if (!isIgnorable(lines[i]) && indentOf(lines[i]) <= parentIndent) break;
    result.push(lines[i]);
  }
  return result;
}

function measureJobMatrix(jobLines) {
  // Every key of a job's mapping shares one indent, so the first body line
  // decides it. A body indented away from the accepted subset would leave
  // `strategy:` unseen and certify one leg for a matrix the runner expands.
  const firstBody = jobLines.findIndex((line) => !isIgnorable(line));
  if (firstBody >= 0 && indentOf(jobLines[firstBody]) !== 4) {
    throw new Error('Expected four-space indentation for job-level keys');
  }
  // Read job-level keys through the mapping parser: a quoted or escaped
  // `"\u0073trategy"` names the same key, and matching raw text skips it and
  // certifies one leg for the matrix behind it.
  const jobKey = (line) => {
    if (isIgnorable(line) || indentOf(line) !== 4) return null;
    return splitKeyValue(stripComment(line.slice(4)));
  };
  const start = jobLines.findIndex((line) => {
    const kv = jobKey(line);
    return kv !== null && kv[0] === 'strategy';
  });
  if (start < 0) return 1;
  const inlineStrategy = jobKey(jobLines[start])[1];
  if (inlineStrategy) {
    if (inlineStrategy.includes('${{')) return null;
    if (inlineStrategy === '{}') return 1;
    throw new Error('Expected block-style strategy');
  }
  const strategyLines = childBlock(jobLines, start, 4);
  const firstStrat = strategyLines.findIndex((line) => !isIgnorable(line));
  if (firstStrat < 0) return 1;
  const stratIndent = indentOf(strategyLines[firstStrat]);
  // A flow mapping on the line below `strategy:` is the inline shape one
  // indent deeper; read as a block body it has no `matrix:` key at all.
  const firstEntry = stripComment(strategyLines[firstStrat].slice(stratIndent));
  if (firstEntry.startsWith('{')) {
    if (firstEntry === '{}') return 1;
    throw new Error('Expected block-style strategy');
  }
  const matrixStart = strategyLines.findIndex((line) => {
    if (isIgnorable(line) || indentOf(line) !== stratIndent) return false;
    const kv = splitKeyValue(line.slice(stratIndent));
    return kv && kv[0] === 'matrix';
  });
  if (matrixStart < 0) return 1;
  const [, inlineMatrix] = splitKeyValue(
    strategyLines[matrixStart].slice(stratIndent),
  );
  return countMatrixLegs(
    inlineMatrix,
    childBlock(strategyLines, matrixStart, stratIndent),
  );
}

export function measureWorkflow(source) {
  const triggers = block(source, /^(?:on|true|'on'|"on"):/);
  if (
    !triggers.some((line) =>
      /^ {2}(['"]?)(pull_request|pull_request_target|merge_group)\1\s*:/.test(
        line,
      ),
    )
  ) {
    return null;
  }
  const jobBlocks = [];
  for (const line of block(source, /^jobs:/)) {
    if (/^ {2}[\w-]+:\s*(?:#.*)?$/.test(line)) jobBlocks.push([]);
    else if (/^ {2}[^#\s]/.test(line))
      throw new Error('Expected block-style job');
    else if (jobBlocks.length) jobBlocks[jobBlocks.length - 1].push(line);
  }
  if (!jobBlocks.length) throw new Error('No jobs found');
  const jobs = jobBlocks.map((jobLines) => {
    let timeout = null;
    const timeoutKey = /^ {4}(['"]?)timeout-minutes\1\s*:\s*/;
    for (const line of jobLines) {
      if (timeoutKey.test(line)) {
        const match = /^(\d+)\s*(?:#.*)?$/.exec(line.replace(timeoutKey, ''));
        // Expressions have no fixed declared budget; count them as unbounded.
        timeout = match ? Number(match[1]) : null;
      }
    }
    return { timeout, legs: measureJobMatrix(jobLines) };
  });
  return [
    jobs.length,
    jobs.reduce((sum, job) => sum + (job.timeout ?? 0), 0),
    jobs.filter((job) => job.timeout === null).length,
    jobs.reduce((sum, job) => sum + (job.legs ?? 0), 0),
    jobs.filter((job) => job.legs === null).length,
  ];
}

export function checkBudget(workflowDir = '.github/workflows') {
  const baseline = new Map();
  for (const line of readFileSync(
    join(workflowDir, '.ci-budget'),
    'utf8',
  ).split('\n')) {
    if (!line.trim() || line.trim().startsWith('#')) continue;
    const match = /^(\d+)\s+(\d+)\s+(\d+)\s+(\d+)\s+(\d+)\s+(\S+\.ya?ml)$/.exec(
      line.trim(),
    );
    if (!match || baseline.has(match[6]))
      throw new Error(`Invalid budget entry: ${line}`);
    baseline.set(match[6], match.slice(1, 6).map(Number));
  }
  const errors = [];
  const labels = [
    'jobs',
    'timeout-minutes',
    'jobs without fixed timeout',
    'expanded jobs',
    'jobs with dynamic matrix',
  ];
  for (const file of readdirSync(workflowDir).sort()) {
    if (!/\.ya?ml$/.test(file)) continue;
    let actual;
    try {
      actual = measureWorkflow(readFileSync(join(workflowDir, file), 'utf8'));
    } catch (error) {
      throw new Error(`${file}: ${error.message}`);
    }
    if (!actual) continue;
    const recorded = baseline.get(file);
    const entry = `${actual.join(' ')} ${file}`;
    if (!recorded) {
      errors.push(`${file}: missing budget; add '${entry}' to .ci-budget`);
      continue;
    }
    const growth = labels.flatMap((label, index) =>
      actual[index] > recorded[index]
        ? [`${label} ${recorded[index]} -> ${actual[index]}`]
        : [],
    );
    if (growth.length) {
      errors.push(
        `${file}: ${growth.join(', ')}; update .ci-budget to '${entry}' if intentional`,
      );
    }
  }
  return errors;
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  try {
    const errors = checkBudget();
    for (const error of errors) console.error(`::error::${error}`);
    if (!errors.length) console.log('PR-stage CI budget holds');
    process.exitCode = errors.length ? 1 : 0;
  } catch (error) {
    console.error(`::error::${error.message}`);
    process.exitCode = 1;
  }
}
