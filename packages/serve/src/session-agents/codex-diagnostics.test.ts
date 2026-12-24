/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, beforeEach, describe, it, expect } from 'vitest';
import { diagnoseCodex } from './codex-diagnostics.js';

describe.skipIf(process.platform === 'win32')(
  'Codex diagnostic process',
  () => {
    let cwd: string;
    beforeEach(async () => {
      cwd = await mkdtemp(join(tmpdir(), 'codex-check-'));
      await writeFile(
        join(cwd, 'worker.cjs'),
        `const fs=require('node:fs');
const log=s=>fs.appendFileSync('calls',s+'\\n');
let buf='';
process.stdin.on('data',chunk=>{
 buf+=chunk;
 let i;
 while((i=buf.indexOf('\\n'))>=0){
  const line=buf.slice(0,i);
  buf=buf.slice(i+1);
  if(!line.trim())continue;
  const {method,id,params}=JSON.parse(line);
  log(method);
  if(method==='initialize')process.stdout.write(JSON.stringify({id,result:{userAgent:'private'}})+'\\n');
  if(method==='account/read' && params.refreshToken===false){
   fs.writeFileSync('worker-ready','1');
   setTimeout(()=>process.stdout.write(JSON.stringify({id,result:{account:null,requiresOpenaiAuth:true}})+'\\n'),100);
  }
 }
});
setInterval(()=>{},1000);`,
      );
      await writeFile(
        join(cwd, 'codex'),
        `#!${process.execPath}
if(process.env.QWEN_SERVER_TOKEN || process.env.QWEN_SESSION_SEND_TOKEN)process.exit(1);
const fs=require('node:fs');
const log=s=>fs.appendFileSync('calls',s+'\\n');
log(process.argv.slice(2).join(' '));
console.error('private stderr');
if(process.argv[2]==='--version'){
 console.log(process.env.VERSION || 'private codex-cli 0.121.0');
 process.exitCode=Number(process.env.EXIT || 0);
}else if(process.env.LAUNCH_WORKER){
 fs.writeFileSync('pid',String(process.pid));
 const worker=require('node:child_process').spawn(process.execPath,['worker.cjs'],{stdio:'inherit'});
 fs.writeFileSync('worker-pid',String(worker.pid));
 const timer=setInterval(()=>{
  if(!fs.existsSync('worker-ready'))return;
  clearInterval(timer);
  process.exit(0);
 },5);
}else{
 fs.writeFileSync('pid',String(process.pid));
 require('node:readline').createInterface({input:process.stdin}).on('line',line=>{
 const {method,id,params}=JSON.parse(line);
 log(method);
 if(process.env.HANG)return;
 if(method==='initialize')console.log(JSON.stringify({id,result:process.env.BAD?{}:{userAgent:'private'}}));
 if(method==='account/read' && params.refreshToken===false)console.log(JSON.stringify({id,...JSON.parse(process.env.REPLY)}));
 });
}`,
        { mode: 0o755 },
      );
    });
    afterEach(async () => {
      await rm(cwd, { recursive: true, force: true });
    });
    const check = (env: NodeJS.ProcessEnv = {}, active = () => true) =>
      diagnoseCodex(
        cwd,
        {
          PATH: '.',
          QWEN_SERVER_TOKEN: 'private',
          QWEN_SESSION_SEND_TOKEN: 'private',
          ...env,
        },
        active,
      );
    it.each([
      [
        { result: { account: { type: 'chatgpt', email: 'private' } } },
        'signed_in',
      ],
      [{ result: { account: { type: 'apiKey' } } }, 'signed_in'],
      [{ result: { account: null, requiresOpenaiAuth: true } }, 'signed_out'],
      [{ result: { account: null, requiresOpenaiAuth: false } }, 'unknown'],
      [{ result: {} }, 'unknown'],
      [{ error: { message: 'private' } }, 'unknown'],
    ] as const)('limits protocol and output for %j', async (reply, status) => {
      expect(await check({ REPLY: JSON.stringify(reply) })).toEqual({
        status,
        version: '0.121.0',
      });
      expect(await readFile(join(cwd, 'calls'), 'utf8')).toBe(
        '--version\napp-server --listen stdio://\ninitialize\ninitialized\naccount/read\n',
      );
      const pid = Number(await readFile(join(cwd, 'pid'), 'utf8'));
      expect(() => process.kill(pid, 0)).toThrow();
    });
    it('honours the override, version floor and workspace lifetime', async () => {
      expect(await check({ QWEN_AGENT_CODEX_PATH: './missing' })).toEqual({
        status: 'missing',
      });
      expect(await check({ VERSION: 'private 0.99.0' })).toEqual({
        status: 'outdated',
        version: '0.99.0',
        minimum: '0.100.0',
      });
      expect(await check({ VERSION: 'private', EXIT: '1' })).toEqual({
        status: 'version_failed',
      });
      expect(await check({}, () => false)).toEqual({ status: 'failed' });
      expect(await readFile(join(cwd, 'calls'), 'utf8')).toBe(
        '--version\n'.repeat(3),
      );
    });
    it('terminates a non-responsive app-server', async () => {
      expect(await check({ HANG: '1' })).toEqual({
        status: 'failed',
        version: '0.121.0',
      });
      const pid = Number(await readFile(join(cwd, 'pid'), 'utf8'));
      expect(() => process.kill(pid, 0)).toThrow();
    }, 15000);
    it('terminates worker descendants when the launcher exits first', async () => {
      expect(await check({ LAUNCH_WORKER: '1' })).toEqual({
        status: 'signed_out',
        version: '0.121.0',
      });
      const pid = Number(await readFile(join(cwd, 'pid'), 'utf8'));
      const workerPid = Number(await readFile(join(cwd, 'worker-pid'), 'utf8'));
      try {
        expect(() => process.kill(pid, 0)).toThrow();
        expect(() => process.kill(workerPid, 0)).toThrow();
      } finally {
        try {
          process.kill(workerPid, 'SIGKILL');
        } catch {
          // Already gone.
        }
      }
    });
    it('allows an unusual version but requires an initialize response', async () => {
      expect(
        await check({
          PATH: '',
          QWEN_AGENT_CODEX_PATH: './codex',
          VERSION: 'private',
          BAD: '1',
        }),
      ).toEqual({ status: 'failed' });
      expect(await readFile(join(cwd, 'calls'), 'utf8')).toBe(
        '--version\napp-server --listen stdio://\ninitialize\n',
      );
    });
  },
);
