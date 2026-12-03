import assert from 'node:assert/strict';
import {spawn, execFileSync} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {readFile, writeFile} from 'node:fs/promises';
import {setTimeout as sleep} from 'node:timers/promises';
import {signedHeaders, runSmoke} from './candidate/deploy/kubernetes/smoke.mjs';

const tenant = 'p5-load';
const actor = 'operator';
const mode = process.argv[2];
const phaseSelection = new Set((process.env.P5_PHASES || 'steady,burst,signals,capacity,stall,drain').split(','));
const signingKey = await readFile(process.env.P5_KEY_FILE, 'utf8');
const api = 'http://127.0.0.1:18080';
const proxy = 'http://127.0.0.1:18083';
const model = 'http://127.0.0.1:19000';
const processes = new Set();
const started = Date.now();
const out = {candidate: process.env.CANDIDATE_SHA, mode, phases: {}, measurements: {}, errors: []};
const resultPath = process.env.P5_RESULT_DIR + '/report.json';
const kubectl = (...args) => execFileSync('kubectl', ['-n', 'p5lab', ...args], {
  timeout: 320_000, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
}).trim();
const mysqlArgs = ['-n', 'p5lab', 'exec', '-i', 'p5-mysql-0', '--', 'sh', '-c',
  'MYSQL_PWD="$MYSQL_PASSWORD" exec mysql --host=127.0.0.1 --user=qwen --batch --raw --skip-column-names --unbuffered qwen_managed_agent'];
const safeId = id => {
  assert.match(id, /^[a-zA-Z0-9_-]+$/);
  return id;
};
const sql = query => execFileSync('kubectl', mysqlArgs, {
  input: query + ';\n', timeout: 20_000, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'],
}).trim();
const dbNow = 'CAST(UNIX_TIMESTAMP(CURRENT_TIMESTAMP(3)) * 1000 AS UNSIGNED)';
const sessionSql = id => sql('SELECT harness_placement_epoch, COALESCE(harness_owner_boot_id, \'\'),'
  + ' COALESCE(harness_claim_requested_at,0), COALESCE(harness_claim_reserved_until,0),'
  + ' COALESCE(harness_instance_id, \'\'), harness_placement_state, is_harness_pull_held'
  + ' FROM ma_session WHERE session_id = \'' + safeId(id) + '\' AND tenant_id = \'' + tenant + '\'').split('\t');
const uid = () => {
  const pods = JSON.parse(kubectl('get','pods','-l','app.kubernetes.io/component=application','-o','json')).items;
  assert.equal(pods.filter(x => x.status.phase === 'Running' && !x.metadata.deletionTimestamp).length, 1);
  return pods.find(x => x.status.phase === 'Running' && !x.metadata.deletionTimestamp).metadata.uid;
};
const harnessPods = () => JSON.parse(kubectl('get','pods','-l','app.kubernetes.io/component=harness','-o','json')).items
  .filter(pod => pod.status.phase === 'Running' && !pod.metadata.deletionTimestamp)
  .map(pod => pod.metadata.name);
const writerLease = session => Number(sql('SELECT COALESCE(MAX(writer_lease_until),0) FROM ma_session_head'
  + " WHERE tenant_id='" + tenant + "' AND harness_session_id='" + safeId(session)
  + "' AND head_kind='MANAGED_SESSION' AND state='ACTIVE'"));
const holderIsLive = session => sql("SELECT IF(s.harness_claim_reserved_until IS NOT NULL,"
  + "s.harness_claim_reserved_until > " + dbNow + ", EXISTS(SELECT 1 FROM ma_session_head h"
  + " WHERE h.tenant_id=s.tenant_id AND h.harness_session_id=s.session_id AND h.head_kind='MANAGED_SESSION'"
  + " AND h.writer_lease_until > " + dbNow + ")) FROM ma_session s WHERE s.tenant_id='" + tenant
  + "' AND s.session_id='" + safeId(session) + "'") === '1';
const activeWriters = session => Number(sql("SELECT COUNT(*) FROM ma_session_head WHERE tenant_id='" + tenant
  + "' AND harness_session_id='" + safeId(session) + "' AND head_kind='MANAGED_SESSION'"
  + " AND state='ACTIVE' AND writer_lease_until > " + dbNow));
const writer = session => sql("SELECT CONCAT(writer_id,':',writer_generation) FROM ma_session_head WHERE tenant_id='" + tenant
  + "' AND harness_session_id='" + safeId(session) + "' AND head_kind='MANAGED_SESSION'");
const terminalCount = (session, turn) => Number(sql("SELECT COUNT(*) FROM ma_public_event WHERE tenant_id='" + tenant
  + "' AND session_id='" + safeId(session) + "' AND turn_id='" + safeId(turn)
  + "' AND event_type IN ('turn.completed','turn.failed','turn.cancelled')"));
const checkStaleWriter = async (session, writer) => {
  const replay = await fetchJson(proxy, '/__p5/replay', {method: 'POST', body: JSON.stringify({session, writer})});
  assert.deepEqual(replay, {status: 403, error: 'writer_credential_invalid'});
  return replay;
};
const waitFor = async (fn, label, timeout = 90_000, interval = 100) => {
  const until = Date.now() + timeout;
  while (Date.now() < until) {
    const result = await fn();
    if (result) return result;
    await sleep(interval);
  }
  throw Error('Timeout: ' + label);
};
async function fetchJson(base, route, opts = {}) {
  const response = await fetch(base + route, {signal: AbortSignal.timeout(10_000), ...opts});
  if (!response.ok) throw Error(route + ' HTTP ' + response.status);
  return response.json();
}
const control = (state = {}) => fetchJson(proxy, '/__p5/control', {
  method: 'POST', body: JSON.stringify({blocked: [], hold: [], full: false, ...state}),
});
const trace = () => fetchJson(proxy, '/__p5/trace');
const modelRoute = (route, marker) => fetchJson(model, '/' + route + '?marker=' + encodeURIComponent(marker));
const modelCalled = marker => waitFor(async () => (await modelRoute('calls', marker)).count > 0, 'model ' + marker);
const routeFor = session => '/v1/agents/sessions/' + safeId(session);
const terminal = event => ['turn.completed', 'turn.failed', 'turn.cancelled'].includes(event.type);
const marker = type => 'P5_' + type + '_' + randomUUID().replaceAll('-', '');
const startForward = async (target, ...ports) => {
  const child = spawn('kubectl', ['-n','p5lab','port-forward','--address','127.0.0.1',target,...ports], {
    stdio: ['ignore','pipe','pipe'],
  });
  processes.add(child);
  child.once('exit', () => processes.delete(child));
  let message = '';
  for (const stream of [child.stdout, child.stderr]) stream.on('data', text => {message += text;});
  await waitFor(() => {
    if (child.exitCode !== null) throw Error(target + ' port-forward: ' + message);
    return ports.every(port => message.includes('127.0.0.1:' + port.split(':')[0]));
  }, target + ' port-forward', 20_000);
  return child;
};
async function stop(child) {
  if (child && child.exitCode === null && child.signalCode === null) {
    child.kill();
    await new Promise(resolve => child.once('exit', resolve));
  }
}
async function request(method, path, value) {
  const url = new URL(path, api);
  const body = value === undefined ? '' : JSON.stringify(value);
  const headers = signedHeaders(method, url, body, signingKey, tenant, actor, method === 'GET' ? undefined : randomUUID());
  const response = await fetch(url, {method, headers, body: body || undefined, signal: AbortSignal.timeout(12_000)});
  const at = Date.now();
  const result = await response.json();
  if (!response.ok) {
    throw Error(method + ' ' + path + ' HTTP ' + response.status + ' ' + (result.code ?? result.error ?? ''));
  }
  return {result, at};
}
function eventStream(session, after) {
  const url = new URL(routeFor(session) + '/events?stream=true', api);
  const stop = new AbortController();
  const rows = [];
  let failure;
  const done = (async () => {
    const response = await fetch(url, {
      headers: { ...signedHeaders('GET', url, '', signingKey, tenant, actor), Accept: 'text/event-stream',
        ...(after ? {'Last-Event-ID': String(after)} : {}) },
      signal: stop.signal,
    });
    assert(response.ok, 'SSE HTTP ' + response.status);
    const decoder = new TextDecoder();
    let text = '';
    for await (const chunk of response.body) {
      text += decoder.decode(chunk, {stream: true}).replaceAll('\r', '');
      let index;
      while ((index = text.indexOf('\n\n')) >= 0) {
        const lines = text.slice(0, index).split('\n');
        text = text.slice(index + 2);
        const data = lines.filter(line => line.startsWith('data:')).map(line => line.slice(5)).join('\n');
        const id = lines.find(line => line.startsWith('id:'))?.slice(3).trim();
        if (data.trim()) rows.push({id: Number(id), event: JSON.parse(data), at: Date.now()});
      }
    }
  })().catch(error => { if (!stop.signal.aborted) failure = error; });
  return {rows,
    next: (predicate, label, ms) => waitFor(() => {
      if (failure) throw failure;
      return rows.find(predicate);
    }, label, ms, 15),
    close: async () => {stop.abort(); await done;},
  };
}
const matches = (turn, type) => ({event}) => event.turn_id === turn && (!type || event.type === type);
async function create(workspace) {
  const {result} = await request('POST','/v1/agents/sessions', {
    agent_id: 'qwen-code',
    ...(workspace ? {workspace: {workspace_id: workspace}} : {}),
  });
  return safeId(result.id);
}
async function submit(session, prompt) {
  const {at, result} = await request('POST', routeFor(session) + '/events', {
    type: 'agent.session.input.message', input: [{type: 'input_text', text: prompt}],
  });
  return {at, id: result.turn_id};
}
async function complete(stream, turn) {
  const item = await stream.next(row => matches(turn)(row) && terminal(row.event), 'terminal ' + turn, 175_000);
  assert.equal(item.event.type, 'turn.completed', JSON.stringify(item.event).slice(0, 450));
  return item;
}
async function close(session) {
  const path = routeFor(session);
  const {result} = await request('POST', path + '/close');
  await waitFor(async () => {
    const {result: op} = await request('GET', path + '/operations/' + result.id);
    if (op.status === 'failed') throw Error('Session close failed: ' + op.error_code);
    return op.status === 'completed';
  }, 'close ' + session, 60_000, 250);
}
async function oneText(session, stream, label) {
  const turn = await submit(session, marker(label));
  const start = await stream.next(row => matches(turn.id)(row)
    && (row.event.type === 'turn.started' || terminal(row.event)), 'started or terminal ' + turn.id, 135_000);
  if (start.event.type !== 'turn.started') {
    const {result} = await request('GET', routeFor(session) + '/turns/' + turn.id);
    throw Error(`${session}/${turn.id} settled before starting: ${result.error_code ?? start.event.type}`);
  }
  const text = await stream.next(matches(turn.id, 'item.output_text.delta'), 'text ' + turn.id);
  await complete(stream, turn.id);
  return {start: Math.max(0, start.at - turn.at), text: Math.max(0, text.at - turn.at)};
}
function add(group, key, value) {
  (out.measurements[group] ??= {})[key] ??= [];
  out.measurements[group][key].push(value);
}
async function phase(name, run) {
  const begin = Date.now();
  try {
    out.phases[name] = {...(await run()), status: 'passed', durationMs: Date.now() - begin};
  } catch (error) {
    const reason = error.stack?.split('\n').slice(0, 7).join('\n') ?? String(error);
    out.phases[name] = {status: 'failed', error: reason, durationMs: Date.now() - begin};
    out.errors.push({phase: name, error: error.message});
  }
  console.log('P5_PHASE ' + name + ' ' + JSON.stringify(out.phases[name]));
  await writeFile(resultPath, JSON.stringify(out, null, 2));
}

async function work(n, width, spacing, task) {
  let next = 0;
  const workers = Array.from({length: width}, async () => {
    while (next < n) {
      const index = next++;
      if (spacing) await sleep(Math.max(0, thisStart + index * spacing - Date.now()));
      try {await task(index);} catch (error) {
        out.errors.push({phase: task.name, index, error: error.message});
        console.log('P5_CASE_ERROR ' + task.name + ' ' + index + ' ' + error.message);
      }
    }
  });
  await Promise.all(workers);
}
let thisStart = 0;
const statusKeys = ['Questions','Innodb_row_lock_waits','Innodb_row_lock_time','Innodb_deadlocks'];
const dbStats = () => Object.fromEntries(sql("SHOW GLOBAL STATUS WHERE Variable_name IN ("
  + statusKeys.map(key => "'" + key + "'").join(',') + ")").split('\n').map(row => {
    const [k,v] = row.split('\t'); return [k,Number(v)];
  }));
const demands = new Map();
let observationQueries = 0;
function observeDemand() {
  const child = spawn('kubectl', mysqlArgs, {stdio: ['pipe','pipe','pipe']});
  processes.add(child);
  child.once('exit', () => processes.delete(child));
  child.stdin.on('error', () => {});
  child.stderr.resume();
  let pending = '';
  child.stdout.on('data', chunk => {
    pending += chunk;
    let idx;
    while ((idx = pending.indexOf('\n')) !== -1) {
      const [id, when] = pending.slice(0, idx).split('\t');
      pending = pending.slice(idx + 1);
      if (!demands.has(id)) demands.set(id, Number(when));
    }
  });
  const timer = setInterval(() => {
    if (child.stdin.writable && !child.stdin.writableNeedDrain) {
      observationQueries++;
      child.stdin.write("SELECT session_id,harness_claim_requested_at FROM ma_session"
        + " WHERE harness_claim_requested_at IS NOT NULL AND tenant_id='" + tenant + "';\n");
    }
  }, 8);
  return async () => {clearInterval(timer); child.stdin.end(); await stop(child);};
}
async function loadText(group, width, spacing) {
  const firstSessions = new Set();
  const workerBefore = runtimeWorkerPids();
  const previous = out.errors.length;
  const before = dbStats();
  const beforeSample = observationQueries;
  const t0 = thisStart = Date.now();
  await work(40, width, spacing, async function textTurns() {
    const session = await create();
    firstSessions.add(session);
    const stream = eventStream(session);
    try {
      const fresh = await oneText(session, stream, 'NEW');
      add(group, 'newTurn', fresh.start);
      add(group, 'newText', fresh.text);
      const held = await oneText(session, stream, 'HELD');
      add(group, 'heldTurn', held.start);
      add(group, 'heldText', held.text);
      await close(session);
    } finally {await stream.close();}
  });
  const elapsed = Date.now() - t0;
  const after = dbStats();
  const workerAfter = runtimeWorkerPids();
  const traces = await trace();
  for (const id of firstSessions) {
    const claim = traces.claims.find(row => row.session === id && row.epoch === 1);
    const acquire = traces.acquisitions.find(row => row.session === id && row.status === 200);
    const demand = demands.get(id);
    if (claim?.reserved && demand) add(group, 'demandToClaim', claim.reserved - 30_000 - demand);
    if (claim?.reserved && acquire) add(group, 'claimToAcquire', acquire.at - (claim.reserved - 30_000));
  }
  assert(firstSessions.size > 0, 'no text Sessions created');
  const resourceRows = sql("SELECT COUNT(*) FROM ma_runtime_binding b JOIN ma_session s"
    + " ON b.tenant_id=s.tenant_id AND b.isolation_key=s.session_id WHERE s.tenant_id='" + tenant
    + "' AND s.workspace_id IS NULL AND s.session_id IN (" + [...firstSessions].map(id => "'" + safeId(id) + "'").join(',') + ')');
  assert.equal(Number(resourceRows), 0, 'unbound text load allocated Runtime bindings');
  assert.deepEqual(workerAfter.toSorted(), workerBefore.toSorted(), 'unbound text load changed live Runtime workers');
  return {sessions: firstSessions.size, errors: out.errors.length - previous, elapsedMs: elapsed,
    unboundRuntimeBindings: Number(resourceRows), workerBefore, workerAfter,
    mysqlQueriesPerSecond: (after.Questions - before.Questions - (observationQueries - beforeSample)) / (elapsed / 1000),
    mysqlRowLockWaits: after.Innodb_row_lock_waits - before.Innodb_row_lock_waits,
    mysqlRowLockMs: after.Innodb_row_lock_time - before.Innodb_row_lock_time,
    mysqlDeadlocks: after.Innodb_deadlocks - before.Innodb_deadlocks};
}
async function signals() {
  const shared = process.env.P5_SIGNAL_WORKSPACE_MODE !== 'distinct';
  const commonWorkspace = shared ? await newWorkspace('P5 shared signal workspace') : null;
  const samples = [];
  let previousSignature = '';
  let pending = '';
  const observer = spawn('kubectl', mysqlArgs, {stdio: ['pipe', 'pipe', 'pipe']});
  processes.add(observer);
  observer.once('exit', () => processes.delete(observer));
  observer.stdin.on('error', () => {});
  observer.stderr.resume();
  observer.stdout.on('data', chunk => {
    pending += chunk;
    for (let index; (index = pending.indexOf('\n')) >= 0;) {
      const [at, signature] = pending.slice(0, index).split('\t');
      pending = pending.slice(index + 1);
      if (signature !== previousSignature) {
        samples.push({at: Number(at), bindings: signature ? signature.split(',') : []});
        previousSignature = signature;
      }
    }
  });
  const scan = setInterval(() => {
    if (!observer.stdin.writable || observer.stdin.writableNeedDrain) return;
    observer.stdin.write('SELECT ' + dbNow + ", COALESCE(GROUP_CONCAT(CONCAT(binding_state,':',binding_id,':',workspace_id,':',"
      + "COALESCE(isolation_key,''),':',COALESCE(storage_id,'')) ORDER BY binding_id), '') FROM ma_runtime_binding "
      + "WHERE tenant_id='" + tenant + "' AND binding_state IN ('DRAINING','LOST','RECOVERY_BLOCKED','OPERATOR_RECOVERY','FAILED');\n");
  }, 35);
  const previous = out.errors.length;
  try { await work(40, 4, 0, async function heldSignals(index) {
    const workspace = commonWorkspace ?? await newWorkspace('P5 signal workspace ' + index);
    const session = await create(workspace);
    const stream = eventStream(session);
    try {
      await oneText(session, stream, 'WARM');
      const pending = marker('CANCEL');
      const cancel = await submit(session, pending);
      await modelCalled(pending);
      const {at} = await request('POST', routeFor(session) + '/events', {type: 'agent.session.cancel', turn_id: cancel.id});
      const end = await stream.next(matches(cancel.id, 'turn.cancelled'), 'cancelled ' + cancel.id);
      add('signals', 'cancellation', Math.max(0, end.at - at));
      await modelRoute('release', pending);
      const approval = await submit(session, marker('APPROVE'));
      const action = await waitFor(async () => {
        const {result} = await request('GET', routeFor(session) + '/actions');
        return result.data.find(row => row.turn_id === approval.id);
      }, 'approval ' + approval.id, 45_000);
      const sent = Date.now();
      const {at: decided} = await request('POST', routeFor(session) + '/actions/' + action.id + '/responses', {
        kind: 'permission', option_id: 'allow', input_revision: action.input_revision, policy_revision: action.policy_revision,
      });
      const result = await stream.next(row => matches(approval.id, 'item.tool_call.updated')(row) && row.at >= sent,
        'approval delivery ' + approval.id);
      add('signals', 'approval', Math.max(0, result.at - decided));
      await complete(stream, approval.id);
      const waiting = marker('MESSAGE');
      const picked = await submit(session, waiting);
      await modelCalled(waiting);
      const queued = marker('QUEUED');
      const {at: queuedAt} = await request('POST', routeFor(session) + '/user-messages', {
        action: 'submit', input: [{type: 'input_text', text: queued}],
      });
      await modelRoute('release', waiting);
      const item = await stream.next(row => row.event.type === 'item.input.added' && JSON.stringify(row.event).includes(queued),
        'queue pickup ' + picked.id);
      add('signals', 'messagePickup', Math.max(0, item.at - queuedAt));
      await complete(stream, picked.id);
    } catch (error) {
      (out.signalFailures ??= []).push({index, session, workspace, at: Date.now(), error: error.message,
        sessionBinding: runtimeBindings(session), runtimeSessions: runtimeSessions(session)});
      throw error;
    } finally {
      try { await close(session); } finally { await stream.close(); }
    }
  }); } finally {
    clearInterval(scan);
    observer.stdin.end();
    await stop(observer);
    out.signalBindingTransitions = samples;
  }
  return {errors: out.errors.length - previous, sharedWorkspace: shared, bindingTransitions: samples.length};
}

async function held(type) {
  const session = await create();
  const stream = eventStream(session);
  const prompt = marker(type);
  const turn = await submit(session, prompt);
  await modelCalled(prompt);
  const cursor = await stream.next(matches(turn.id, 'turn.started'), 'held started');
  return {session, stream, prompt, turn, cursor};
}
async function fullAndUnclaimed() {
  const holders = [];
  const extra = [];
  const count = Number(process.env.P5_SLOTS) * 2;
  try {
    const settled = await Promise.allSettled(Array.from({length: count}, () => held('HOLD')));
    for (const value of settled) if (value.status === 'fulfilled') holders.push(value.value);
    assert.equal(holders.length, count, 'resident slots filled');
    const rows = (await trace()).claims.filter(row => holders.some(x => row.session === x.session));
    const byHarness = Object.fromEntries([...new Set(rows.map(row => row.instance))].map(id =>
      [id, rows.filter(row => row.instance === id).length]));
    assert.deepEqual(Object.values(byHarness).sort(), [count / 2, count / 2]);
    const oldestSamples = [];
    const zeroSlotsStart = Date.now();
    for (let j = 0; j < 40; j += 10) {
      const batch = await Promise.all(Array.from({length: 10}, async () => {
        const session = await create();
        const stream = eventStream(session);
        return {session, stream, turn: await submit(session, marker('UNCLAIMED'))};
      }));
      extra.push(...batch);
    }
    try {
      for (let i = 0; i < 4; i++) {
        await sleep(6_000);
        const demand = await fetchJson(api, '/actuator/metrics/managed.harness.claim.demand');
        const age = await fetchJson(api, '/actuator/metrics/managed.harness.claim.oldest_age');
        oldestSamples.push({sinceFullMs: Date.now() - zeroSlotsStart,
          demand: demand.measurements[0].value, oldestAgeSeconds: age.measurements[0].value});
      }
      const statuses = await Promise.all(extra.map(async item => {
        const end = await item.stream.next(row => matches(item.turn.id)(row) && terminal(row.event),
          'unclaimed ' + item.turn.id, 145_000);
        const {result} = await request('GET', routeFor(item.session) + '/turns/' + item.turn.id);
        assert.equal(end.event.type, 'turn.failed');
        assert.equal(result.error_code, 'hosted_harness_capacity_unavailable');
        const demand = demands.get(item.session);
        assert(demand > 0, 'recorded demand timestamp');
        const ms = end.at - Math.max(demand, item.turn.at);
        add('capacity', 'noSlot', ms);
        return {session: item.session, ms};
      }));
      return {queued: statuses.length, occupants: byHarness, gauges: oldestSamples};
    } finally {
      await Promise.all(extra.map(async item => {
        try { await close(item.session); } finally { await item.stream.close(); }
      }));
    }
  } finally {
    const results = await Promise.allSettled(holders.map(async item => {
      try {
        await modelRoute('release', item.prompt);
        await complete(item.stream, item.turn.id);
        await close(item.session);
      } finally {await item.stream.close();}
    }));
    const failures = results.filter(result => result.status === 'rejected');
    assert.equal(failures.length, 0, failures.map(result => result.reason.message).join('; '));
  }
}

async function fault(arm) {
  const workspace = await newWorkspace('P5 ' + arm + ' recovery');
  const session = await create(workspace);
  const stream = eventStream(session);
  try {
    await oneText(session, stream, 'WARM');
    const placement = sessionSql(session);
    assert(harnessPods().includes(placement[4]), 'resolve the live holder Pod');
    const oldWriter = writer(session);
    assert.equal(await fetchJson(proxy, `/__p5/saved-writer?session=${session}&writer=${safeId(placement[1])}`), true);
    const leaseBefore = writerLease(session);
    assert(leaseBefore > Date.now(), 'old writer is active before injection');
    const runtimeBefore = runtimeBindings(session);
    assert(runtimeBefore.some(binding => binding.endsWith(':READY')), 'bound worker was ready');
    const from = Date.now();
    if (arm === 'stall') {
      await control({blocked: [placement[4]]});
      await waitFor(async () => (await trace()).polls[placement[4]]?.lastBlockedAt >= from, 'first rejected holder poll', 45_000, 200);
    } else {
      kubectl('delete', 'pod', safeId(placement[4]), '--wait=false');
      await waitFor(() => sessionSql(session)[5] === 'RELEASED', 'clean release', 75_000, 200);
    }
    const checkpoints = [];
    const probe = setInterval(() => {
      try {
        const row = sessionSql(session);
        const entry = {at: Date.now(), epoch: Number(row[0]), owner: row[4], state: row[5], writerLeaseUntil: writerLease(session)};
        if (checkpoints.at(-1)?.epoch !== entry.epoch || checkpoints.at(-1)?.writerLeaseUntil !== entry.writerLeaseUntil
          || checkpoints.at(-1)?.state !== entry.state) checkpoints.push(entry);
      } catch (error) { console.log('P5_CHECKPOINT_ERROR ' + error.message); }
    }, 1000);
    let end, turn;
    try {
      if (arm === 'stall') {
        await waitFor(() => sessionSql(session)[5] === 'RELEASED' || !holderIsLive(session),
          'blocked holder stopped renewing its writer lease', 155_000, 500);
        assert(harnessPods().includes(placement[4]), 'stalled Pod is still running');
      }
      turn = await submit(session, marker('AFTER'));
      end = await complete(stream, turn.id);
    } finally {
      clearInterval(probe);
      out[arm] = {oldOwner: placement[4], oldEpoch: Number(placement[0]), from, leaseBefore,
        runtimeBefore, checkpoints, poll: (await trace()).polls[placement[4]]};
    }
    const successor = sessionSql(session);
    assert.notEqual(successor[4], placement[4]);
    assert(Number(successor[0]) > Number(placement[0]), 'successor epoch advanced');
    assert.equal(terminalCount(session, turn.id), 1);
    assert.equal(activeWriters(session), 1);
    const successorWriter = writer(session);
    assert.notEqual(successorWriter, oldWriter, 'writer identity or generation changed');
    const staleWriter = await checkStaleWriter(session, placement[1]);
    const successorRuntime = runtimeBindings(session);
    assert(successorRuntime.some(binding => binding.endsWith(':READY')), 'successor has a ready binding');
    await close(session);
    return {elapsedMs: end.at - from, from: placement[4], to: successor[4], epoch: Number(successor[0]),
      oldWriter, successorWriter, successorRuntime, staleWriter};
  } finally {
    await control();
    await stream.close();
  }
}

let forward;
async function recreate() {
  const running = await held('HOLD');
  const reserved = await create();
  const waiting = eventStream(reserved);
  try {
    const oldUid = uid();
    const oldDb = kubectl('get','pod','p5-mysql-0','-o','jsonpath={.metadata.uid}');
    const old = sessionSql(running.session);
    assert.equal(old[6], '1', 'old Turn is pull-held');
    assert.equal(old[5], 'ACTIVE');
    const oldHarness = harnessPods().toSorted();
    assert.equal(oldHarness.length, 2);
    await control({hold: [reserved]});
    const queued = await submit(reserved, marker('PENDING'));
    const reservation = await waitFor(() => {
      const row = sessionSql(reserved);
      return Number(row[2]) > 0 && Number(row[3]) > Date.now() ? row : null;
    }, 'live claim reservation with persisted demand', 25_000, 100);
    assert(Number(reservation[3]) - Date.now() > 5_000, 'reservation live when Recreate started');
    const strategy = kubectl('get','deployment','p5','-o','jsonpath={.spec.strategy.type}');
    assert.equal(strategy, 'Recreate');
    await running.stream.close();
    await waiting.close();
    const t0 = Date.now();
    kubectl('rollout','restart','deployment','p5');
    await stop(forward);
    kubectl('rollout','status','deployment','p5','--timeout=285s');
    const newUid = uid();
    assert.notEqual(newUid, oldUid);
    assert.equal(kubectl('get','pod','p5-mysql-0','-o','jsonpath={.metadata.uid}'), oldDb);
    forward = await startForward('deployment/p5','18080:8080');
    assert.deepEqual(harnessPods().toSorted(), oldHarness, 'Server Recreate leaves the Harness Pods running');
    await control();
    await modelRoute('release', running.prompt);
    const resumed = eventStream(running.session, running.cursor.id);
    const claimed = eventStream(reserved);
    try {
      assert(running.cursor.id > 0, 'positive SSE cursor');
      const end = await resumed.next(row => matches(running.turn.id)(row) && terminal(row.event), 'resumed original turn', 230_000);
      assert(end.id > running.cursor.id, 'SSE advanced');
      assert(resumed.rows.every(row => row.id > running.cursor.id), 'SSE did not redeliver consumed cursor');
      await complete(claimed, queued.id);
      const newTurn = await oneText(running.session, resumed, 'AFTER');
      const after = sessionSql(running.session);
      const newReservation = sessionSql(reserved);
      assert(Number(after[0]) >= Number(old[0]), 'active Turn placement epoch is monotonic');
      assert(Number(newReservation[0]) >= Number(reservation[0]), 'reserved Turn placement epoch is monotonic');
      for (const item of [running, {session: reserved, turn: queued}]) {
        const terminals = sql("SELECT COUNT(*) FROM ma_public_event WHERE tenant_id='" + tenant
          + "' AND session_id='" + safeId(item.session) + "' AND turn_id='" + safeId(item.turn.id)
          + "' AND event_type IN ('turn.completed','turn.failed','turn.cancelled')");
        assert.equal(terminals, '1', 'exactly one terminal for each in-flight Turn');
        const writers = sql("SELECT COUNT(*) FROM ma_session_head WHERE tenant_id='" + tenant
          + "' AND harness_session_id='" + safeId(item.session) + "' AND head_kind='MANAGED_SESSION'"
          + " AND state='ACTIVE' AND writer_lease_until > " + dbNow);
        assert.equal(writers, '1', 'one effective current writer per Session');
      }
      const replay = Number(after[0]) > Number(old[0]) ? await checkStaleWriter(running.session, old[1]) : null;
      await close(running.session); await close(reserved);
      const unboundAfterClose = [running.session, reserved].map(session => ({session,
        bindings: runtimeBindings(session), runtimeSessions: runtimeSessions(session), events: environmentEvents(session)}));
      assert(unboundAfterClose.every(row => row.bindings.length === 0 && row.runtimeSessions.length === 0 && row.events === 0),
        'unbound Runtime resources and events stay absent across Recreate');
      return {oldUid, newUid, dbUid: oldDb, readyAndRecoveredMs: Date.now() - t0, cursor: running.cursor.id,
        resumedEventId: end.id, inFlightOutcome: end.event.type, reservedOutcome: 'turn.completed',
        oldEpoch: Number(old[0]), newEpoch: Number(after[0]),
        reservedEpoch: Number(reservation[0]), allocatedEpoch: Number(newReservation[0]), staleWriter: replay,
        unboundAfterClose, sameHarnessPods: oldHarness, nextTurnStartMs: newTurn.start};
    } finally {await resumed.close(); await claimed.close();}
  } finally {
    await running.stream.close();
    await waiting.close();
    await modelRoute('release', running.prompt);
    await control();
  }
}


const runtimeBindings = session => sql(`SELECT CONCAT(binding_id,':',binding_state) FROM ma_runtime_binding WHERE tenant_id='${tenant}' AND isolation_key='${safeId(session)}' ORDER BY binding_id`)
  .split('\n').filter(Boolean);
const runtimeWorkerPids = () => kubectl('exec', 'deploy/p5', '-c', 'server', '--', 'sh', '-c',
  'for p in /proc/[0-9]*; do [ "$(cat "$p/comm" 2>/dev/null)" = node ] || continue; tr "\\000" "\\n" < "$p/cmdline" 2>/dev/null | grep -Fxq managed-runtime-worker && echo "${p##*/}"; done; true')
  .split('\n').filter(Boolean);
const dbSession = session => sql(`SELECT CONCAT(status,':',COALESCE(workspace_id,'UNBOUND')) FROM ma_session WHERE tenant_id='${tenant}' AND session_id='${safeId(session)}'`);
const runtimeSessions = session => sql(`SELECT CONCAT(runtime_session_id,':',session_state) FROM ma_runtime_session WHERE tenant_id='${tenant}' AND harness_session_id='${safeId(session)}' ORDER BY runtime_session_id`)
  .split('\n').filter(Boolean);
const environmentEvents = session => Number(sql(`SELECT COUNT(*) FROM ma_public_event WHERE tenant_id='${tenant}' AND session_id='${safeId(session)}' AND event_type LIKE 'environment.%'`));

async function newWorkspace(displayName) {
  const {result} = await request('POST', '/api/agent/web-shell/v1/workspaces/create', {displayName, idempotencyKey: randomUUID()});
  return safeId(result.workspaceId ?? result.workspace_id);
}

async function verifyUnboundText() {
  out.unbound = {beforeWorkerPids: runtimeWorkerPids(), sessions: []};
  assert.deepEqual(out.unbound.beforeWorkerPids, [], 'fresh deployment starts with no Runtime workers');
  for (let n = 0; n < 3; n++) {
    const session = await create();
    const stream = eventStream(session);
    const evidence = {session};
    out.unbound.sessions.push(evidence);
    try {
      evidence.turns = [await oneText(session, stream, 'UNBOUND'), await oneText(session, stream, 'FOLLOWUP')];
      evidence.environmentEvents = environmentEvents(session);
      evidence.afterTurnBindings = runtimeBindings(session);
      evidence.afterTurnRuntimeSessions = runtimeSessions(session);
      evidence.afterTurnWorkerPids = runtimeWorkerPids();
      await close(session);
      assert.equal(dbSession(session), 'CLOSED:UNBOUND');
      evidence.closed = true;
    } finally { await stream.close(); }
  }
  await sleep(3000);
  for (const evidence of out.unbound.sessions) {
    evidence.afterCloseBindings = runtimeBindings(evidence.session);
    evidence.afterCloseRuntimeSessions = runtimeSessions(evidence.session);
    evidence.afterCloseEnvironmentEvents = environmentEvents(evidence.session);
  }
  out.unbound.afterCloseWorkerPids = runtimeWorkerPids();
  assert(out.unbound.sessions.every(row => row.environmentEvents === 0 && row.afterCloseEnvironmentEvents === 0
    && row.afterTurnBindings.length === 0 && row.afterCloseBindings.length === 0 && row.afterTurnWorkerPids.length === 0
    && row.afterTurnRuntimeSessions.length === 0 && row.afterCloseRuntimeSessions.length === 0)
    && out.unbound.afterCloseWorkerPids.length === 0, 'unbound text allocated Runtime resources');
  return {closed: out.unbound.sessions.length};
}

async function verifyWorkspaceTool() {
  const workspace = await newWorkspace('P5 bound Runtime verification');
  const initialWorkers = runtimeWorkerPids();
  const session = await create(workspace);
  const stream = eventStream(session);
  const prompt = marker('APPROVE');
  const evidence = {workspace, session};
  out.workspaceTool = evidence;
  try {
    assert.equal(dbSession(session), 'ACTIVE:' + workspace);
    const turn = await submit(session, prompt);
    evidence.turn = turn.id;
    const action = await waitFor(async () => {
      const {result} = await request('GET', routeFor(session) + '/actions');
      return result.data.find(row => row.turn_id === turn.id);
    }, 'write_file approval', 45_000);
    await request('POST', routeFor(session) + '/actions/' + action.id + '/responses', {
      kind: 'permission', option_id: 'allow',
      input_revision: action.input_revision, policy_revision: action.policy_revision,
    });
    evidence.terminal = (await complete(stream, turn.id)).event.type;
    evidence.bindings = runtimeBindings(session);
    evidence.workerPids = runtimeWorkerPids().filter(pid => !initialWorkers.includes(pid));
    assert(evidence.bindings.some(binding => binding.endsWith(':READY')), 'Workspace Runtime binding is ready');
    assert(evidence.workerPids.length > 0, 'Workspace worker PID observed before close');
    const files = kubectl('exec', 'deploy/p5', '-c', 'server', '--',
      'find', '/workspaces', '-type', 'f', '-name', prompt + '.txt').split('\n').filter(Boolean);
    assert.equal(files.length, 1, 'fixture tool wrote exactly one marker file');
    evidence.contents = kubectl('exec', 'deploy/p5', '-c', 'server', '--', 'cat', files[0]);
    assert.equal(evidence.contents, 'approved');
    await close(session);
    assert.equal(dbSession(session), 'CLOSED:' + workspace);
    await waitFor(() => evidence.workerPids.every(pid => !runtimeWorkerPids().includes(pid)), 'closed Workspace worker exit', 40_000, 500);
    evidence.bindingsAfterClose = runtimeBindings(session);
    evidence.runtimeSessionsAfterClose = runtimeSessions(session);
    assert(evidence.bindingsAfterClose.length > 0 && evidence.bindingsAfterClose.every(binding => binding.endsWith(':RELEASED')),
      'Workspace Session binding is released after close');
    evidence.closed = true;
    return {fileVerified: true, closed: true};
  } finally { await stream.close(); }
}

let sampler;
try {
  await startForward('service/p5-fixture', '19000:9000');
  if (mode !== 'mixed') await startForward('deployment/p5-fixture', '18083:8083');
  forward = await startForward('deployment/p5','18080:8080');
  assert.equal(kubectl('get','deployment','p5','-o','jsonpath={.spec.replicas}'), '1');
  assert.equal(kubectl('get','deployment','p5','-o','jsonpath={.spec.strategy.type}'), 'Recreate');
  out.mysql = sql('SELECT VERSION()');
  out.podUid = uid();
  const enabled = kubectl('get', 'deployment', 'p5', '-o', 'jsonpath={.spec.template.spec.containers[?(@.name=="server")].env[?(@.name=="QWEN_MANAGED_AGENT_RUNTIME_BROKER_ENABLED")].value}');
  assert.equal(enabled, 'true');
  out.runtimeEnabled = enabled;
  if (mode === 'mixed') {
    if (process.env.P5_PREFLIGHT === 'turn') {
      await phase('signed-turn', signedTurn);
    } else {
      await phase('signed-smoke', () => runSmoke({baseUrl: api, signingKey, tenant, actor, timeoutMs: 150_000}));
      await phase('unbound-text', verifyUnboundText);
      await phase('bound-workspace-write-file', verifyWorkspaceTool);
    }
  } else {
  await phase('readiness-and-signed-smoke', async () => {
    const response = await fetch(api + '/actuator/health/readiness');
    assert.equal(response.status, 200);
    if (process.env.P5_PREFLIGHT === 'turn') return signedTurn();
    const start = await runSmoke({baseUrl: api, signingKey, tenant, actor, timeoutMs: 150_000, keepSession: true});
    const placement = sessionSql(start.sessionId);
    assert.equal(placement[6], '1');
    assert(harnessPods().includes(placement[4]));
    await close(start.sessionId);
    return {...start, holder: placement[4], closed: true};
  });
  assert.equal(out.phases['readiness-and-signed-smoke'].status, 'passed', 'Workload preflight');
  if (mode === 'recreate') {
    await phase('recreate', recreate);
  } else {
    if (['steady', 'burst', 'capacity'].some(name => phaseSelection.has(name))) sampler = observeDemand();
    if (phaseSelection.has('steady')) await phase('steady', () => loadText('steady', 4, 600));
    if (phaseSelection.has('burst')) await phase('burst', () => loadText('burst', 8, 0));
    if (phaseSelection.has('signals')) await phase('held-signals', signals);
    if (phaseSelection.has('capacity')) {
      await phase('full-and-no-slot', fullAndUnclaimed);
      await phase('post-capacity-smoke', () => runSmoke({baseUrl: api, signingKey, tenant, actor, timeoutMs: 150_000}));
    }
    if (phaseSelection.has('stall')) await phase('poll-stall', () => fault('stall'));
    if (phaseSelection.has('drain')) await phase('clean-drain', () => fault('drain'));
  }
  }
} catch (error) {
  out.errors.push({phase: 'verification', error: error.message});
  console.error(error.message);
} finally {
  await sampler?.();
  await Promise.all([...processes].map(stop));
  const percentile = (values, fraction) => values.toSorted((a,b)=>a-b)[Math.max(0,Math.ceil(values.length * fraction)-1)];
  out.summary = Object.fromEntries(Object.entries(out.measurements).map(([group, samples]) => [group,
    Object.fromEntries(Object.entries(samples).map(([key, values]) => [key, {
      n: values.length, p50Ms: percentile(values, .5), p95Ms: percentile(values,.95),
      minMs: Math.min(...values), maxMs: Math.max(...values),
    }]))]));
  const limits = {newTurn: 3000, heldTurn: 1000, demandToClaim: 1500, claimToAcquire: 1000,
    cancellation: 1000, approval: 1000, noSlot: 125000};
  if (mode === 'load') {
    const required = {steady: ['newTurn','heldTurn','newText','heldText','demandToClaim','claimToAcquire'],
      burst: ['newTurn','heldTurn','newText','heldText','demandToClaim','claimToAcquire'],
      signals: ['cancellation','approval','messagePickup'], capacity: ['noSlot']};
    out.targets = [];
    for (const [group, keys] of Object.entries(required).filter(([group]) => phaseSelection.has(group))) for (const key of keys) {
      const result = out.summary[group]?.[key];
      out.targets.push({group,key, limitMs: limits[key], n: result?.n ?? 0, p95Ms: result?.p95Ms,
        status: (result?.n ?? 0) < 40 ? 'insufficient' : (!limits[key] || result.p95Ms <= limits[key] ? 'passed' : 'missed')});
    }
  }
  out.elapsedMs = Date.now() - started;
  console.log('P5_SUMMARY ' + JSON.stringify({summary: out.summary, targets: out.targets, errors: out.errors.length}));
  await writeFile(resultPath, JSON.stringify(out, null, 2));
}
if (out.errors.length || out.targets?.some(target => target.status !== 'passed')) process.exitCode = 1;

async function signedTurn() {
  const session = await create();
  const stream = eventStream(session);
  try {
    const timing = await oneText(session, stream, 'SMOKE');
    const placement = sessionSql(session);
    assert.equal(placement[6], '1');
    assert(harnessPods().includes(placement[4]));
    await close(session);
    return {session, timing, holder: placement[4]};
  } finally { await stream.close(); }
}
