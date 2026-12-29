import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';

const executable = process.argv[2];
assert.ok(executable, 'Pass the path to the native Skydive hotkey helper');
const helpers = [];

function start() {
  const child = spawn(executable, [], { stdio: ['pipe', 'pipe', 'inherit'] });
  const exited = once(child, 'exit');
  // A launch error may arrive before the caller can await the exit.
  void exited.catch(() => {});
  let replies = '';
  child.stdout.setEncoding('ascii');
  child.stdout.on('data', (data) => {
    replies += data;
  });
  const helper = {
    child,
    exited,
    replies: () => replies,
    async registered() {
      for (let attempt = 0; attempt < 100 && replies.length < 2; attempt++) {
        if (child.exitCode !== null || child.signalCode !== null) break;
        await delay(20);
      }
      assert.match(replies, /^[1!][2?]$/, 'expected one reply per shortcut');
      return replies;
    },
    async stop() {
      child.stdin.end();
      for (let attempt = 0; attempt < 100; attempt++) {
        if (child.exitCode !== null || child.signalCode !== null) {
          assert.deepEqual(await exited, [0, null]);
          return;
        }
        await delay(20);
      }
      assert.fail('the helper did not exit after the parent pipe closed');
    },
  };
  helpers.push(helper);
  return helper;
}

try {
  const owner = start();
  const claimed = await owner.registered();
  assert.match(claimed, /[12]/, 'at least one shortcut must be available');
  const contender = start();
  const conflicts = await contender.registered();
  for (const [index, ready, unavailable] of [
    [0, '1', '!'],
    [1, '2', '?'],
  ]) {
    if (claimed[index] === ready) assert.equal(conflicts[index], unavailable);
  }
  await contender.stop();

  owner.child.stdin.write('es');
  await delay(40);
  assert.equal(owner.replies(), claimed, 'parent input cannot invoke actions');
  await owner.stop();
  const replacement = start();
  const reclaimed = await replacement.registered();
  for (const [index, ready] of [
    [0, '1'],
    [1, '2'],
  ]) {
    if (claimed[index] === ready) assert.equal(reclaimed[index], ready);
  }
  await replacement.stop();
  process.stdout.write(
    'Native hotkey registration, conflicts, and pipe shutdown passed.\n',
  );
} finally {
  for (const { child, exited } of helpers) {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    if (child.pid) await exited;
  }
}
