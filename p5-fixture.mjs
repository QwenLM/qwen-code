import { createServer } from 'node:http';
import { createServer as createTlsServer } from 'node:https';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';

const role = process.argv[2];
const calls = new Map();
const releases = new Set();
const claims = [];
const acquisitions = [];
const commits = new Map();
const polls = new Map();
const javaOrigin = 'https://p5-internal:8081';
const relayOrigin = 'https://p5-fixture:8082';
let control = { blocked: [], hold: [], full: false };
const raw = async (req) => {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  return Buffer.concat(chunks);
};
const json = (res, data, status = 200) => {
  res.writeHead(status, {'content-type': 'application/json'});
  res.end(JSON.stringify(data));
};

async function model(req, res) {
  const url = new URL(req.url, 'http://fixture');
  if (url.pathname === '/ready') return json(res, {ready: true});
  const marker = url.searchParams.get('marker');
  if (url.pathname === '/calls') return json(res, {count: calls.get(marker) ?? 0});
  if (url.pathname === '/release') {
    releases.add(marker);
    return json(res, {});
  }
  if (url.pathname === '/v1/models') return json(res, {object: 'list', data: [{id: 'p5-fixture', object: 'model'}]});
  if (req.method !== 'POST' || !url.pathname.endsWith('/chat/completions')) {
    return json(res, {error: 'unknown model route'}, 404);
  }
  const body = JSON.parse(await raw(req));
  let prompt, toolResult = false;
  for (const m of body.messages ?? []) {
    const text = JSON.stringify(m.content);
    const match = m.role === 'user' && /(?:K8S_SMOKE|P5_[A-Z]+)_[A-Za-z0-9]+/.exec(text);
    if (match) {
      prompt = match[0];
      toolResult = false;
    } else if (m.role === 'tool') {
      toolResult = true;
    }
  }
  if (!prompt) throw Error('fixture prompt marker missing');
  res.writeHead(200, {'content-type': 'text/event-stream'});
  res.flushHeaders();
  if (!toolResult) calls.set(prompt, (calls.get(prompt) ?? 0) + 1);
  if (!toolResult && /^P5_(CANCEL|HOLD|MESSAGE)_/.test(prompt)) {
    const deadline = Date.now() + 300_000;
    while (!releases.has(prompt) && !res.destroyed && Date.now() < deadline) await sleep(50);
    if (res.destroyed) return;
  }
  const chunk = (delta, finish_reason) => 'data: ' + JSON.stringify({
    id: prompt, object: 'chat.completion.chunk', created: 0, model: 'p5-fixture',
    choices: [{index: 0, delta, finish_reason}],
  }) + '\n\n';
  let tool;
  if (!toolResult && prompt.startsWith('P5_APPROVE_')) {
    tool = {name: 'write_file', arguments: JSON.stringify({file_path: prompt + '.txt', content: 'approved\n'})};
  } else if (!toolResult && prompt.startsWith('P5_MESSAGE_')) {
    tool = {name: 'glob', arguments: JSON.stringify({pattern: '*.txt'})};
  }
  if (tool && !(body.tools ?? []).some((item) => item.function?.name === tool.name)) {
    throw Error('fixture tool missing: ' + tool.name);
  }
  const delta = tool ? {tool_calls: [{index: 0, id: 'tool-' + prompt, type: 'function', function: tool}]} :
    {content: prompt};
  res.end(chunk({role: 'assistant', ...delta}, null) + chunk({}, tool ? 'tool_calls' : 'stop') + 'data: [DONE]\n\n');
}

async function fromJava(method, path, headers, body) {
  const headersToSend = {...headers};
  for (const key of ['host', 'content-length', 'connection', 'transfer-encoding', 'accept-encoding']) {
    delete headersToSend[key];
  }
  const response = await fetch(javaOrigin + path, {
    method, headers: headersToSend, body: body.length ? body : undefined,
    signal: AbortSignal.timeout(29_000),
  });
  return {status: response.status, headers: response.headers, body: Buffer.from(await response.arrayBuffer())};
}

function relayStore(data) {
  const store = data?.managedSessionStore;
  if (store?.baseUrl !== javaOrigin) return false;
  store.baseUrl = relayOrigin;
  return true;
}

async function admin(req, res) {
  const url = new URL(req.url, 'http://fixture');
  const body = await raw(req);
  if (url.pathname === '/ready') return json(res, {ready: true});
  if (url.pathname === '/__p5/control' && req.method === 'POST') {
    control = JSON.parse(body);
    return json(res, {ok: true});
  }
  if (url.pathname === '/__p5/trace') return json(res, {claims, acquisitions, polls: Object.fromEntries(polls)});
  if (url.pathname === '/__p5/saved-writer') {
    return json(res, commits.has(url.searchParams.get('session') + ':' + url.searchParams.get('writer')));
  }
  if (url.pathname === '/__p5/replay' && req.method === 'POST') {
    const {session, writer} = JSON.parse(body);
    const replay = commits.get(session + ':' + writer);
    if (!replay) throw Error('No successful commit captured for the old writer');
    const response = await fromJava('POST', replay.path, replay.headers, Buffer.from(replay.body, 'base64'));
    const payload = JSON.parse(response.body);
    return json(res, {status: response.status, error: payload.code ?? payload.error?.code ?? payload.error});
  }
  return json(res, {code: 'unknown_fixture_route'}, 404);
}

async function proxy(req, res) {
  const url = new URL(req.url, relayOrigin);
  const body = await raw(req);
  const isPoll = url.pathname.endsWith('/managed-harness-work/v1/poll');
  const isAcquire = url.pathname.endsWith('/writers:acquire');
  const isCommit = /\/transactions:commit(?:-v2)?$/.test(url.pathname);
  let forwardedBody = body;
  let poll;
  if (isPoll) {
    poll = JSON.parse(body);
    const observation = polls.get(poll.instanceId) ?? {};
    if (control.blocked.includes(poll.instanceId)) {
      observation.lastBlockedAt = Date.now();
      polls.set(poll.instanceId, observation);
      return json(res, {code: 'fixture_poll_stall'}, 503);
    }
    if (control.full) forwardedBody = JSON.stringify({...poll, freeSlots: 0});
  }
  const response = await fromJava(req.method, req.url, req.headers, forwardedBody);
  let output = response.body;
  if (isPoll && response.status === 200) {
    const observation = polls.get(poll.instanceId) ?? {};
    observation.lastSuccessfulAt = Date.now();
    polls.set(poll.instanceId, observation);
    const reply = JSON.parse(output);
    for (const claim of reply.claims ?? []) {
      if (!claims.some(row => row.session === claim.sessionId && row.epoch === claim.placementEpoch)) {
        claims.push({session: claim.sessionId, epoch: claim.placementEpoch, reserved: claim.reservedUntil,
          instance: poll.instanceId, boot: poll.bootId, at: Date.now(), freeSlots: poll.freeSlots});
      }
      relayStore(claim.load);
    }
    for (const item of reply.requests ?? []) {
      if (item.method !== 'POST' || !item.body || !(item.path === '/session' || item.path.endsWith('/load'))) continue;
      const data = JSON.parse(Buffer.from(item.body, 'base64'));
      if (relayStore(data)) item.body = Buffer.from(JSON.stringify(data)).toString('base64');
    }
    if (control.hold.length) {
      output = Buffer.from(JSON.stringify({
        ...reply, claims: (reply.claims ?? []).filter(item => !control.hold.includes(item.sessionId)),
        requests: (reply.requests ?? []).filter(item => !control.hold.includes(item.sessionId)),
      }));
    } else {
      output = Buffer.from(JSON.stringify(reply));
    }
  }
  if (isAcquire) {
    const parts = url.pathname.split('/');
    const session = decodeURIComponent(parts.at(-2));
    acquisitions.push({session, status: response.status, at: Date.now()});
  }
  if (isCommit && response.status === 200) {
    const session = decodeURIComponent(url.pathname.split('/').at(-2));
    const {writerId} = JSON.parse(body);
    commits.set(session + ':' + writerId, {path: req.url, body: body.toString('base64'), headers: req.headers});
  }
  const downstream = Object.fromEntries(response.headers);
  for (const key of ['content-length', 'content-encoding', 'connection', 'transfer-encoding', 'keep-alive']) {
    delete downstream[key];
  }
  res.writeHead(response.status, downstream);
  res.end(output);
}

const handle = (handler) => (req, res) => handler(req, res).catch(error => {
  console.error(error.message);
  if (!res.headersSent) return json(res, {error: 'fixture_error'}, 500);
  res.destroy();
});
if (role === 'model') {
  const server = createServer(handle(model));
  server.listen(9000, '0.0.0.0');
  await once(server, 'listening');
} else {
  const tls = createTlsServer({
    key: readFileSync('/tls/tls.key'), cert: readFileSync('/tls/tls.crt'),
  }, handle(proxy));
  const controlServer = createServer(handle(admin));
  tls.listen(8082, '0.0.0.0');
  controlServer.listen(8083, '0.0.0.0');
  await Promise.all([once(tls, 'listening'), once(controlServer, 'listening')]);
}
