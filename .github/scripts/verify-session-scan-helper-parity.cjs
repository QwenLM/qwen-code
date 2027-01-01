#!/usr/bin/env node
// Committed-vs-rebuilt parity battery for the vendored qwen-session-scan helper.
// Kept in a file rather than inline in the workflow: a single `node -e` argument
// is bounded by Linux MAX_ARG_STRLEN (131072 bytes), which the whole-file workflow
// size ratchet (470000 bytes) does not see. Invoked as:
//   node .github/scripts/verify-session-scan-helper-parity.cjs <committed> <rebuilt>
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const committed = process.argv[2];
const rebuilt = process.argv[3];
const execPrefix = process.env.EXEC_PREFIX || '';
const helperTimeout = execPrefix ? 30000 : 10000;
// FIFOs and the nofollow symlink-refusal fixtures are Unix-only: Windows has no
// mkfifo and the helper's open_regular_nofollow refusal is cfg(unix). Skip those
// fixtures there; the digest check and cross-platform behavioral parity still run.
const isUnix = process.platform !== 'win32';
const runHelper = (bin, args, opts = {}) =>
  execPrefix
    ? execFileSync(execPrefix, [bin, ...args], opts)
    : execFileSync(bin, args, opts);
// Ask the build script for the digest instead of re-deriving it: it owns the
// framing, the fail-closed source-tree guards and the exclusion of trailing
// test modules. A second copy here is how that exclusion would drift.
const expectedSha = execFileSync(
  process.execPath,
  ['scripts/build_session_scan.mjs', '--print-source-sha256'],
  { encoding: 'utf8', timeout: helperTimeout },
).trim();
assert.match(expectedSha, /^[0-9a-f]{64}$/, 'build script printed no digest');

const rebuiltSha = runHelper(rebuilt, ['--source-sha256'], {
  encoding: 'utf8',
  timeout: helperTimeout,
}).trim();
assert.equal(rebuiltSha, expectedSha, 'rebuilt binary source sha256 mismatch');

const committedSha = runHelper(committed, ['--source-sha256'], {
  encoding: 'utf8',
  timeout: helperTimeout,
}).trim();
assert.equal(
  committedSha,
  expectedSha,
  `committed ${committed} is stale (${committedSha} !== ${expectedSha}); rebuild via node scripts/build_session_scan.mjs ${process.env.TARGET}`,
);

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-session-scan-ci-'));
try {
  const chats = path.join(tmp, 'chats');
  fs.mkdirSync(chats);
  const write = (id, body) =>
    fs.writeFileSync(path.join(chats, `${id}.jsonl`), body);

  // Normal session with 55 KiB memory_catalog_snapshot + custom title
  const id1 = '11111111-1111-4111-8111-111111111101';
  write(
    id1,
    [
      JSON.stringify({
        type: 'system',
        subtype: 'session_source',
        cwd: tmp,
        sessionId: id1,
        timestamp: '2026-12-03T00:00:00.000Z',
        systemPayload: { sourceType: 'default' },
      }),
      JSON.stringify({
        type: 'user',
        cwd: tmp,
        sessionId: id1,
        timestamp: '2026-12-03T00:00:01.000Z',
        message: { role: 'user', parts: [{ text: 'hello 🚀' }] },
      }),
      JSON.stringify({
        type: 'system',
        subtype: 'memory_catalog_snapshot',
        cwd: tmp,
        sessionId: id1,
        timestamp: '2026-12-03T00:00:02.000Z',
        padding: 'm'.repeat(55 * 1024),
      }),
      JSON.stringify({
        type: 'system',
        subtype: 'custom_title',
        cwd: tmp,
        sessionId: id1,
        timestamp: '2026-12-03T00:00:03.000Z',
        systemPayload: { customTitle: '标题', titleSource: 'manual' },
      }),
    ].join('\n') + '\n',
  );

  // Zero-byte file -> skipped cleanly
  write('11111111-1111-4111-8111-111111111102', '');

  // Symlinked .title.json pointing outside chats -> must NOT disclose outside title
  const id3 = '11111111-1111-4111-8111-111111111103';
  const outsideTitle = path.join(tmp, 'outside.title.json');
  fs.writeFileSync(
    outsideTitle,
    JSON.stringify({
      version: 1,
      displayName: 'OUTSIDE TITLE',
      source: 'manual',
    }),
  );
  write(
    id3,
    JSON.stringify({
      type: 'assistant',
      cwd: tmp,
      sessionId: id3,
      timestamp: '2026-12-03T00:00:00.000Z',
    }) + '\n',
  );
  if (isUnix)
    fs.symlinkSync(outsideTitle, path.join(chats, `${id3}.title.json`));

  // FIFO .title.json -> must NOT hang
  const id4 = '11111111-1111-4111-8111-111111111104';
  write(
    id4,
    JSON.stringify({
      type: 'assistant',
      cwd: tmp,
      sessionId: id4,
      timestamp: '2026-12-03T00:00:00.000Z',
    }) + '\n',
  );
  if (isUnix) execFileSync('mkfifo', [path.join(chats, `${id4}.title.json`)]);

  // Tail lone surrogate custom_title -> must escalate to fallback
  const id5 = '11111111-1111-4111-8111-111111111105';
  write(
    id5,
    JSON.stringify({
      type: 'user',
      cwd: tmp,
      sessionId: id5,
      timestamp: '2026-12-03T00:00:00.000Z',
      message: { role: 'user', parts: [{ text: 'surrogate' }] },
    }) +
      '\n' +
      `{"type":"system","subtype":"custom_title","cwd":${JSON.stringify(tmp)},"sessionId":"${id5}","timestamp":"2026-12-03T00:00:01.000Z","systemPayload":{"customTitle":"bad\\uD800title","titleSource":"manual"}}\n`,
  );

  const outCommitted = runHelper(committed, ['scan-catalog', chats], {
    encoding: 'utf8',
    timeout: helperTimeout,
  });
  const outRebuilt = runHelper(rebuilt, ['scan-catalog', chats], {
    encoding: 'utf8',
    timeout: helperTimeout,
  });
  assert.equal(
    outCommitted,
    outRebuilt,
    'committed and rebuilt scan-catalog outputs differ',
  );

  const parsed = JSON.parse(outCommitted);
  const byName = new Map(parsed.entries.map((e) => [e.name, e]));
  assert.equal(byName.get(`${id1}.jsonl`)?.status, 'ok');
  assert.equal(byName.get(`${id1}.jsonl`)?.customTitle, '标题');
  assert.equal(
    byName.get('11111111-1111-4111-8111-111111111102.jsonl')?.status,
    'skip',
  );
  if (isUnix) {
    assert.equal(
      byName.get(`${id3}.jsonl`)?.titleSidecar,
      undefined,
      'symlinked .title.json must be refused',
    );
    assert.equal(
      byName.get(`${id4}.jsonl`)?.titleSidecar,
      undefined,
      'FIFO .title.json must not block',
    );
  }
  assert.equal(
    byName.get(`${id5}.jsonl`)?.status,
    'fallback',
    'tail lone surrogate must escalate to fallback',
  );

  const idsCommitted = runHelper(committed, ['scan-project-ids', chats], {
    encoding: 'utf8',
    timeout: helperTimeout,
  });
  const idsRebuilt = runHelper(rebuilt, ['scan-project-ids', chats], {
    encoding: 'utf8',
    timeout: helperTimeout,
  });
  assert.equal(
    idsCommitted,
    idsRebuilt,
    'committed and rebuilt scan-project-ids outputs differ',
  );

  // prune-transcript parity: CRLF/LF framing, provenance, hook_lifecycle, malformed dropped key, slice, line_too_large, symlink refusal
  const ptFile = path.join(tmp, 'transcript.jsonl');
  const l1 = JSON.stringify({
    uuid: 'u1',
    parentUuid: null,
    sessionId: id1,
    timestamp: '2026-12-03T00:00:00.000Z',
    type: 'user',
    provenance: 'real_user',
    message: {
      role: 'user',
      parts: [
        { text: 'hi' },
        { inlineData: { mimeType: 'image/png', data: 'A'.repeat(200) } },
      ],
    },
    toolCallResult: { big: 'x'.repeat(500) },
  });
  const l2 = JSON.stringify({
    uuid: 'u2',
    parentUuid: 'u1',
    sessionId: id1,
    timestamp: '2026-12-03T00:00:01.000Z',
    type: 'system',
    subtype: 'ui_telemetry',
    systemPayload: {
      uiEvent: { 'event.name': 'hook_lifecycle', status: 'ok', extra: 'keep' },
    },
  });
  const l3 = '{"uuid":"u3","toolCallResult":NaN}';
  fs.writeFileSync(ptFile, l1 + '\r\n' + l2 + '\n' + l3 + '\n');

  const ptCommitted = runHelper(committed, ['prune-transcript', ptFile], {
    encoding: 'utf8',
    timeout: helperTimeout,
  });
  const ptRebuilt = runHelper(rebuilt, ['prune-transcript', ptFile], {
    encoding: 'utf8',
    timeout: helperTimeout,
  });
  assert.equal(
    ptCommitted,
    ptRebuilt,
    'committed and rebuilt prune-transcript outputs differ',
  );

  const ptLines = ptCommitted.trimEnd().split('\n');
  assert.equal(ptLines.length, 4);
  const header = JSON.parse(ptLines[0]);
  assert.equal(header.version, 1);
  assert.equal(header.bytesRead, fs.statSync(ptFile).size);
  assert.equal(header.endsWithNewline, true);

  const [o1, len1, body1] = ptLines[1].split('\t');
  assert.equal(Number(o1), 0);
  assert.equal(Number(len1), Buffer.byteLength(l1));
  const rec1 = JSON.parse(body1);
  assert.equal(rec1.provenance, 'real_user');
  assert.equal(rec1.toolCallResult, undefined);
  assert.equal(rec1.message.parts[1].inlineData.mimeType, 'image/png');
  assert.equal(rec1.message.parts[1].inlineData.data, '');

  const [o2, len2, body2] = ptLines[2].split('\t');
  assert.equal(Number(o2), Buffer.byteLength(l1 + '\r\n'));
  assert.equal(Number(len2), Buffer.byteLength(l2));
  assert.equal(JSON.parse(body2).systemPayload.uiEvent.extra, 'keep');

  const [o3, len3, body3] = ptLines[3].split('\t');
  assert.equal(Number(o3), Buffer.byteLength(l1 + '\r\n' + l2 + '\n'));
  assert.equal(Number(len3), Buffer.byteLength(l3));
  assert.equal(
    body3,
    l3,
    'malformed JSON inside dropped key must be emitted verbatim',
  );

  const sliceStart = Buffer.byteLength(l1 + '\r\n');
  const sliceLen = Buffer.byteLength(l2 + '\n');
  const sliceOut = runHelper(
    rebuilt,
    [
      'prune-transcript',
      ptFile,
      '--start-offset',
      String(sliceStart),
      '--end-offset',
      String(sliceStart + sliceLen),
    ],
    { encoding: 'utf8', timeout: helperTimeout },
  );
  const sliceCommitted = runHelper(
    committed,
    [
      'prune-transcript',
      ptFile,
      '--start-offset',
      String(sliceStart),
      '--end-offset',
      String(sliceStart + sliceLen),
    ],
    { encoding: 'utf8', timeout: helperTimeout },
  );
  assert.equal(
    sliceOut,
    sliceCommitted,
    'rebuilt and committed slice outputs differ',
  );
  const sliceLines = sliceOut.trimEnd().split('\n');
  assert.equal(sliceLines.length, 2);
  const sliceHeader = JSON.parse(sliceLines[0]);
  assert.equal(sliceHeader.bytesRead, sliceLen);
  assert.equal(sliceHeader.endsWithNewline, true);
  const [so, slen, sbody] = sliceLines[1].split('\t');
  assert.equal(Number(so), sliceStart);
  assert.equal(Number(slen), Buffer.byteLength(l2));
  assert.equal(JSON.parse(sbody).uuid, 'u2');

  // No-trailing-newline fixture must report endsWithNewline: false and emit final line
  const noNlFile = path.join(tmp, 'no-nl.jsonl');
  const noNlContent = l1 + '\n' + l2;
  fs.writeFileSync(noNlFile, noNlContent);
  const noNlRebuilt = runHelper(rebuilt, ['prune-transcript', noNlFile], {
    encoding: 'utf8',
    timeout: helperTimeout,
  });
  const noNlCommitted = runHelper(committed, ['prune-transcript', noNlFile], {
    encoding: 'utf8',
    timeout: helperTimeout,
  });
  assert.equal(
    noNlRebuilt,
    noNlCommitted,
    'rebuilt and committed no-trailing-newline outputs differ',
  );
  const noNlLines = noNlRebuilt.trimEnd().split('\n');
  assert.equal(noNlLines.length, 3);
  const noNlHeader = JSON.parse(noNlLines[0]);
  assert.equal(noNlHeader.bytesRead, Buffer.byteLength(noNlContent));
  assert.equal(noNlHeader.endsWithNewline, false);

  // Multi-threaded (>1 MiB, >=2 workers) parity across both rebuilt and committed
  const mtFile = path.join(tmp, 'mt-transcript.jsonl');
  const mtPad = 'Z'.repeat(2048);
  const mtLines = [];
  for (let i = 0; i < 600; i += 1) {
    mtLines.push(
      JSON.stringify({
        uuid: 'm-' + i,
        parentUuid: i === 0 ? null : 'm-' + (i - 1),
        sessionId: id1,
        timestamp: '2026-12-03T00:00:00.000Z',
        type: 'assistant',
        toolCallResult: { big: mtPad },
        message: { role: 'model', parts: [{ text: 'ok-' + i }] },
      }),
    );
  }
  fs.writeFileSync(mtFile, mtLines.join('\n') + '\n');
  assert.ok(
    fs.statSync(mtFile).size > 1024 * 1024,
    'multi-threaded fixture must exceed 1 MiB',
  );
  const mtRebuilt1 = runHelper(
    rebuilt,
    ['prune-transcript', mtFile, '--threads', '1'],
    { encoding: 'utf8', timeout: helperTimeout, maxBuffer: 16 * 1024 * 1024 },
  );
  const mtRebuilt4 = runHelper(
    rebuilt,
    ['prune-transcript', mtFile, '--threads', '4'],
    { encoding: 'utf8', timeout: helperTimeout, maxBuffer: 16 * 1024 * 1024 },
  );
  const mtCommitted4 = runHelper(
    committed,
    ['prune-transcript', mtFile, '--threads', '4'],
    { encoding: 'utf8', timeout: helperTimeout, maxBuffer: 16 * 1024 * 1024 },
  );
  assert.equal(
    mtRebuilt4,
    mtRebuilt1,
    'rebuilt multi-threaded output must match --threads 1 byte-for-byte',
  );
  assert.equal(
    mtRebuilt4,
    mtCommitted4,
    'rebuilt and committed multi-threaded outputs differ',
  );

  // Single-pass --emit-hash (1T vs 4T vs OpenSSL) + verify-prefix (chunkRoot, single-bit tamper, sha256 upgrade)
  const mtHash1 = runHelper(
    rebuilt,
    [
      'prune-transcript',
      mtFile,
      '--emit-hash',
      '--chunk-size',
      '131072',
      '--threads',
      '1',
    ],
    { encoding: 'utf8', timeout: helperTimeout, maxBuffer: 16 * 1024 * 1024 },
  );
  const mtHash4 = runHelper(
    rebuilt,
    [
      'prune-transcript',
      mtFile,
      '--emit-hash',
      '--chunk-size',
      '131072',
      '--threads',
      '4',
    ],
    { encoding: 'utf8', timeout: helperTimeout, maxBuffer: 16 * 1024 * 1024 },
  );
  const mtHashCommitted = runHelper(
    committed,
    [
      'prune-transcript',
      mtFile,
      '--emit-hash',
      '--chunk-size',
      '131072',
      '--threads',
      '4',
    ],
    { encoding: 'utf8', timeout: helperTimeout, maxBuffer: 16 * 1024 * 1024 },
  );
  assert.equal(
    mtHash4,
    mtHash1,
    'rebuilt --emit-hash multi-threaded output must match --threads 1',
  );
  assert.equal(
    mtHash4,
    mtHashCommitted,
    'rebuilt and committed --emit-hash outputs differ',
  );
  const mtHashLines = mtHash4.trimEnd().split('\n');
  const mtHashTrailer = mtHashLines.pop();
  assert.ok(mtHashTrailer.startsWith('#hash\t'), 'missing #hash trailer');
  assert.equal(
    mtHashLines.join('\n') + '\n',
    mtRebuilt4,
    '--emit-hash pruned lines must match legacy output',
  );
  const mtHashMeta = JSON.parse(mtHashTrailer.slice('#hash\t'.length));
  assert.equal(
    mtHashMeta.snapshotStable,
    true,
    '--emit-hash must report snapshotStable: true on unmodified file',
  );
  const mtBytes = fs.readFileSync(mtFile);
  const mtExpectedSha = crypto
    .createHash('sha256')
    .update(mtBytes)
    .digest('hex');
  assert.equal(
    mtHashMeta.sha256,
    mtExpectedSha,
    '--emit-hash sha256 must match OpenSSL',
  );
  const vpRebuilt = JSON.parse(
    runHelper(
      rebuilt,
      [
        'verify-prefix',
        mtFile,
        '--prefix-size',
        String(mtBytes.length),
        '--chunk-size',
        '131072',
        '--expected-chunk-root',
        mtHashMeta.chunkRoot,
        '--require-trailing-newline',
      ],
      { encoding: 'utf8', timeout: helperTimeout },
    ),
  );
  const vpCommitted = JSON.parse(
    runHelper(
      committed,
      [
        'verify-prefix',
        mtFile,
        '--prefix-size',
        String(mtBytes.length),
        '--chunk-size',
        '131072',
        '--expected-chunk-root',
        mtHashMeta.chunkRoot,
        '--require-trailing-newline',
      ],
      { encoding: 'utf8', timeout: helperTimeout },
    ),
  );
  assert.equal(
    vpRebuilt.matched,
    true,
    'rebuilt verify-prefix must match untouched file',
  );
  assert.equal(
    vpCommitted.matched,
    true,
    'committed verify-prefix must match untouched file',
  );
  const vpUpgrade1 = JSON.parse(
    runHelper(
      rebuilt,
      [
        'verify-prefix',
        mtFile,
        '--prefix-size',
        String(mtBytes.length),
        '--chunk-size',
        '131072',
        '--expected-sha256',
        mtExpectedSha,
        '--require-trailing-newline',
        '--threads',
        '1',
      ],
      { encoding: 'utf8', timeout: helperTimeout },
    ),
  );
  const vpUpgrade4 = JSON.parse(
    runHelper(
      rebuilt,
      [
        'verify-prefix',
        mtFile,
        '--prefix-size',
        String(mtBytes.length),
        '--chunk-size',
        '131072',
        '--expected-sha256',
        mtExpectedSha,
        '--require-trailing-newline',
        '--threads',
        '4',
      ],
      { encoding: 'utf8', timeout: helperTimeout },
    ),
  );
  assert.deepEqual(
    vpUpgrade4,
    vpUpgrade1,
    'parallel verify-prefix --expected-sha256 must match --threads 1',
  );
  assert.equal(
    vpUpgrade4.matched,
    true,
    'verify-prefix --expected-sha256 must match',
  );
  assert.equal(
    vpUpgrade4.chunkRoot,
    mtHashMeta.chunkRoot,
    'upgrade chunkRoot must match --emit-hash',
  );
  assert.ok(mtBytes.length > 131072 * 8 + 7, 'mtFile must span >8 chunks');
  const mtTampered = Buffer.from(mtBytes);
  mtTampered[131072 * 8 + 7] ^= 0x01;
  const mtTamperedFile = path.join(tmp, 'mt-tampered.jsonl');
  fs.writeFileSync(mtTamperedFile, mtTampered);
  const vpTampered = JSON.parse(
    runHelper(
      rebuilt,
      [
        'verify-prefix',
        mtTamperedFile,
        '--prefix-size',
        String(mtBytes.length),
        '--chunk-size',
        '131072',
        '--expected-chunk-root',
        mtHashMeta.chunkRoot,
        '--require-trailing-newline',
      ],
      { encoding: 'utf8', timeout: helperTimeout },
    ),
  );
  assert.equal(
    vpTampered.matched,
    false,
    'single-bit tamper must fail verify-prefix',
  );

  // Negative witness for --require-trailing-newline (R1-2)
  const mtNoNl = mtBytes.subarray(0, mtBytes.length - 1);
  const mtNoNlFile = path.join(tmp, 'mt-no-nl.jsonl');
  fs.writeFileSync(mtNoNlFile, mtNoNl);
  const mtNoNlHash = JSON.parse(
    runHelper(
      rebuilt,
      [
        'prune-transcript',
        mtNoNlFile,
        '--emit-hash',
        '--chunk-size',
        '131072',
        '--threads',
        '4',
      ],
      { encoding: 'utf8', timeout: helperTimeout, maxBuffer: 16 * 1024 * 1024 },
    )
      .trimEnd()
      .split('\n')
      .pop()
      .slice('#hash\t'.length),
  );
  assert.equal(
    JSON.parse(
      runHelper(
        rebuilt,
        [
          'verify-prefix',
          mtNoNlFile,
          '--prefix-size',
          String(mtNoNl.length),
          '--chunk-size',
          '131072',
          '--expected-chunk-root',
          mtNoNlHash.chunkRoot,
          '--require-trailing-newline',
        ],
        { encoding: 'utf8', timeout: helperTimeout },
      ),
    ).matched,
    false,
    '--require-trailing-newline must reject non-newline prefix',
  );
  assert.equal(
    JSON.parse(
      runHelper(
        rebuilt,
        [
          'verify-prefix',
          mtNoNlFile,
          '--prefix-size',
          String(mtNoNl.length),
          '--chunk-size',
          '131072',
          '--expected-chunk-root',
          mtNoNlHash.chunkRoot,
        ],
        { encoding: 'utf8', timeout: helperTimeout },
      ),
    ).matched,
    true,
    'without --require-trailing-newline non-newline prefix must still match',
  );

  // Production shape prefix_size < file_len with tail-tamper control (R1-3)
  const shortPrefixEnd = mtBytes.indexOf(0x0a, 512 * 1024) + 1;
  assert.ok(
    shortPrefixEnd > 512 * 1024 && shortPrefixEnd < mtBytes.length - 1024,
    'shortPrefixEnd must lie strictly before EOF',
  );
  const shortHash = JSON.parse(
    runHelper(
      rebuilt,
      [
        'prune-transcript',
        mtFile,
        '--start-offset',
        '0',
        '--end-offset',
        String(shortPrefixEnd),
        '--emit-hash',
        '--chunk-size',
        '131072',
        '--threads',
        '4',
      ],
      { encoding: 'utf8', timeout: helperTimeout, maxBuffer: 16 * 1024 * 1024 },
    )
      .trimEnd()
      .split('\n')
      .pop()
      .slice('#hash\t'.length),
  );
  const mtTailMut = Buffer.from(mtBytes);
  mtTailMut[shortPrefixEnd + 10] ^= 0x01;
  const mtTailMutFile = path.join(tmp, 'mt-tail-mut.jsonl');
  fs.writeFileSync(mtTailMutFile, mtTailMut);
  assert.equal(
    JSON.parse(
      runHelper(
        rebuilt,
        [
          'verify-prefix',
          mtTailMutFile,
          '--prefix-size',
          String(shortPrefixEnd),
          '--chunk-size',
          '131072',
          '--expected-chunk-root',
          shortHash.chunkRoot,
          '--require-trailing-newline',
        ],
        { encoding: 'utf8', timeout: helperTimeout },
      ),
    ).matched,
    true,
    'tamper strictly past prefix_size must still match',
  );
  const mtInsideMut = Buffer.from(mtBytes);
  mtInsideMut[shortPrefixEnd - 10] ^= 0x01;
  const mtInsideMutFile = path.join(tmp, 'mt-inside-mut.jsonl');
  fs.writeFileSync(mtInsideMutFile, mtInsideMut);
  assert.equal(
    JSON.parse(
      runHelper(
        rebuilt,
        [
          'verify-prefix',
          mtInsideMutFile,
          '--prefix-size',
          String(shortPrefixEnd),
          '--chunk-size',
          '131072',
          '--expected-chunk-root',
          shortHash.chunkRoot,
          '--require-trailing-newline',
        ],
        { encoding: 'utf8', timeout: helperTimeout },
      ),
    ).matched,
    false,
    'tamper inside prefix_size must fail',
  );

  for (const binPath of [rebuilt, committed]) {
    let overflowCode = 0;
    try {
      runHelper(
        binPath,
        ['prune-transcript', ptFile, '--max-line-bytes', '32'],
        { stdio: 'pipe', timeout: helperTimeout },
      );
    } catch (e) {
      overflowCode = e.status;
      assert.equal(JSON.parse(String(e.stderr)).code, 'line_too_large');
    }
    assert.equal(overflowCode, 3, 'line overflow must exit with code 3');

    if (isUnix) {
      const symPt = path.join(
        tmp,
        'sym-transcript-' + path.basename(binPath) + '.jsonl',
      );
      if (!fs.existsSync(symPt)) fs.symlinkSync(ptFile, symPt);
      let symFailed = false;
      try {
        runHelper(binPath, ['prune-transcript', symPt], {
          stdio: 'pipe',
          timeout: helperTimeout,
        });
      } catch {
        symFailed = true;
      }
      assert.equal(symFailed, true, 'symlinked transcript must be refused');
    }
  }

  // Symlinked .jsonl pointing outside chats + FIFO .jsonl -> search-sessions must refuse both
  const id6 = '11111111-1111-4111-8111-111111111106';
  const outsideSession = path.join(tmp, 'outside.jsonl');
  fs.writeFileSync(
    outsideSession,
    JSON.stringify({
      type: 'user',
      cwd: tmp,
      sessionId: id6,
      timestamp: '2026-12-03T00:00:00.000Z',
      message: { role: 'user', parts: [{ text: 'hello 🚀' }] },
    }) + '\n',
  );
  if (isUnix) fs.symlinkSync(outsideSession, path.join(chats, `${id6}.jsonl`));
  const id7 = '11111111-1111-4111-8111-111111111107';
  if (isUnix) execFileSync('mkfifo', [path.join(chats, `${id7}.jsonl`)]);

  const searchCommitted = runHelper(
    committed,
    ['search-sessions', chats, '--query-stdin', '--max-files', '20'],
    { input: 'hello 🚀', encoding: 'utf8', timeout: helperTimeout },
  );
  const searchRebuilt = runHelper(
    rebuilt,
    ['search-sessions', chats, '--query-stdin', '--max-files', '20'],
    { input: 'hello 🚀', encoding: 'utf8', timeout: helperTimeout },
  );
  assert.equal(
    searchCommitted,
    searchRebuilt,
    'committed and rebuilt search-sessions outputs differ',
  );
  const searchEvents = searchCommitted
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line));
  assert.equal(searchEvents[0]?.type, 'header');
  assert.equal(searchEvents[searchEvents.length - 1]?.type, 'done');
  const matchedNames = searchEvents
    .filter((e) => e.type === 'match')
    .map((e) => e.name);
  assert.deepEqual(
    matchedNames,
    [`${id1}.jsonl`],
    'search-sessions must match regular file only and refuse symlink/FIFO',
  );

  // Equal-mtime tie-breaking must pick the lexicographically smallest filename deterministically
  const tieDir = path.join(tmp, 'tie-chats');
  fs.mkdirSync(tieDir);
  const tieTime = new Date('2026-12-04T00:00:00.000Z');
  for (const tid of [
    'ffffffff-1111-4111-8111-111111111111',
    '00000001-1111-4111-8111-111111111111',
    '55555555-1111-4111-8111-111111111111',
  ]) {
    const tp = path.join(tieDir, `${tid}.jsonl`);
    fs.writeFileSync(
      tp,
      JSON.stringify({
        type: 'user',
        cwd: tmp,
        sessionId: tid,
        timestamp: '2026-12-04T00:00:00.000Z',
        message: { role: 'user', parts: [{ text: 'tie-token' }] },
      }) + '\n',
    );
    fs.utimesSync(tp, tieTime, tieTime);
  }
  const tieOut = runHelper(
    committed,
    ['search-sessions', tieDir, '--query-stdin', '--max-files', '1'],
    { input: 'tie-token', encoding: 'utf8', timeout: helperTimeout },
  );
  const tieMatches = tieOut
    .trim()
    .split('\n')
    .map((l) => JSON.parse(l))
    .filter((e) => e.type === 'match')
    .map((e) => e.name);
  assert.deepEqual(
    tieMatches,
    ['00000001-1111-4111-8111-111111111111.jsonl'],
    'search-sessions must break equal-mtime ties by filename asc',
  );

  // scan-artifacts parity: multi-file batch, active-chain filtering, snapshot subtype, malformed/symlink/FIFO fallback, and line/retained budgets
  const artDir = path.join(tmp, 'art-chats');
  fs.mkdirSync(artDir);
  const artId1 = '22222222-2222-4222-8222-222222222201';
  const artPath1 = path.join(artDir, `${artId1}.jsonl`);
  fs.writeFileSync(
    artPath1,
    [
      JSON.stringify({
        uuid: 'u1',
        parentUuid: null,
        sessionId: artId1,
        cwd: tmp,
        timestamp: '2026-12-07T00:00:00.000Z',
        version: '0.29.5',
        type: 'user',
        message: { role: 'user', parts: [{ text: 'hi' }] },
      }),
      JSON.stringify({
        uuid: 'a-old',
        parentUuid: 'u1',
        sessionId: artId1,
        cwd: tmp,
        timestamp: '2026-12-07T00:00:01.000Z',
        version: '0.29.5',
        type: 'assistant',
      }),
      JSON.stringify({
        uuid: 'art-old',
        parentUuid: 'a-old',
        sessionId: artId1,
        cwd: tmp,
        timestamp: '2026-12-07T00:00:02.000Z',
        version: '0.29.5',
        type: 'system',
        subtype: 'session_artifact_event',
        systemPayload: {
          v: 2,
          sessionId: artId1,
          sequence: 1,
          recordedAt: '2026-12-07T00:00:02.000Z',
          changes: [],
        },
      }),
      JSON.stringify({
        uuid: 'a-cur',
        parentUuid: 'u1',
        sessionId: artId1,
        cwd: tmp,
        timestamp: '2026-12-07T00:00:03.000Z',
        version: '0.29.5',
        type: 'assistant',
      }),
      JSON.stringify({
        uuid: 'art-cur',
        parentUuid: 'a-cur',
        sessionId: artId1,
        cwd: tmp,
        timestamp: '2026-12-07T00:00:04.000Z',
        version: '0.29.5',
        type: 'system',
        subtype: 'session_artifact_event',
        systemPayload: {
          v: 2,
          sessionId: artId1,
          sequence: 2,
          recordedAt: '2026-12-07T00:00:04.000Z',
          changes: [],
        },
      }),
      JSON.stringify({
        uuid: 'art-snap',
        parentUuid: 'art-cur',
        sessionId: artId1,
        cwd: tmp,
        timestamp: '2026-12-07T00:00:05.000Z',
        version: '0.29.5',
        type: 'system',
        subtype: 'session_artifact_snapshot',
        systemPayload: {
          v: 2,
          sessionId: artId1,
          sequence: 3,
          recordedAt: '2026-12-07T00:00:05.000Z',
          artifacts: [],
          tombstonedIds: [],
          stickyEphemeralIds: [],
        },
      }),
    ].join('\n') + '\n',
  );
  const artId2 = '22222222-2222-4222-8222-222222222202';
  const artPath2 = path.join(artDir, `${artId2}.jsonl`);
  fs.writeFileSync(
    artPath2,
    '{"uuid":"u1","parentUuid":null,"sessionId":"' +
      artId2 +
      '","type":"user"}{"uuid":"u2"}\n',
  );
  const artSym = path.join(artDir, 'sym.jsonl');
  const artFifo = path.join(artDir, 'fifo.jsonl');
  if (isUnix) {
    fs.symlinkSync(artPath1, artSym);
    execFileSync('mkfifo', [artFifo]);
  }
  const artReq = [
    {
      key: 'k1',
      path: artPath1,
      expectedSessionId: artId1,
      expectedSize: fs.statSync(artPath1).size,
    },
    {
      key: 'k2',
      path: artPath2,
      expectedSessionId: artId2,
      expectedSize: fs.statSync(artPath2).size,
    },
  ];
  if (isUnix) {
    artReq.push(
      {
        key: 'ksym',
        path: artSym,
        expectedSessionId: artId1,
        expectedSize: fs.statSync(artPath1).size,
      },
      {
        key: 'kfifo',
        path: artFifo,
        expectedSessionId: artId1,
        expectedSize: 0,
      },
    );
  }
  const artReqLines = artReq.map((r) => JSON.stringify(r)).join('\n') + '\n';
  const parseArtBatch = (raw) => {
    const evs = raw
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l));
    assert.equal(evs[0]?.type, 'header');
    assert.equal(evs[evs.length - 1]?.type, 'done');
    return new Map(
      evs.filter((e) => e.type === 'result').map((e) => [e.key, e]),
    );
  };
  const artCommittedMap = parseArtBatch(
    runHelper(committed, ['scan-artifacts', '-'], {
      input: artReqLines,
      encoding: 'utf8',
      timeout: helperTimeout,
    }),
  );
  const artRebuiltMap = parseArtBatch(
    runHelper(rebuilt, ['scan-artifacts', '-'], {
      input: artReqLines,
      encoding: 'utf8',
      timeout: helperTimeout,
    }),
  );
  assert.deepEqual(
    artCommittedMap,
    artRebuiltMap,
    'committed and rebuilt scan-artifacts outputs differ',
  );
  assert.equal(artCommittedMap.get('k1')?.status, 'ok');
  assert.deepEqual(
    artCommittedMap.get('k1')?.artifactRecords.map((r) => r.uuid),
    ['art-cur', 'art-snap'],
  );
  assert.equal(
    artCommittedMap.get('k2')?.status,
    'fallback',
    'glued JSON must fallback',
  );
  if (isUnix) {
    assert.equal(
      artCommittedMap.get('ksym')?.status,
      'fallback',
      'symlink must fallback',
    );
    assert.equal(
      artCommittedMap.get('kfifo')?.status,
      'fallback',
      'FIFO must fallback',
    );
  }

  const budgetReq =
    JSON.stringify({
      key: 'kb',
      path: artPath1,
      expectedSessionId: artId1,
      expectedSize: fs.statSync(artPath1).size,
    }) + '\n';
  const lineBudgetC = parseArtBatch(
    runHelper(committed, ['scan-artifacts', '-', '--max-line-bytes', '64'], {
      input: budgetReq,
      encoding: 'utf8',
      timeout: helperTimeout,
    }),
  );
  const lineBudgetR = parseArtBatch(
    runHelper(rebuilt, ['scan-artifacts', '-', '--max-line-bytes', '64'], {
      input: budgetReq,
      encoding: 'utf8',
      timeout: helperTimeout,
    }),
  );
  assert.deepEqual(
    lineBudgetC,
    lineBudgetR,
    'scan-artifacts --max-line-bytes outputs differ',
  );
  assert.equal(lineBudgetC.get('kb')?.status, 'line_too_large');

  const retBudgetC = parseArtBatch(
    runHelper(
      committed,
      ['scan-artifacts', '-', '--max-retained-bytes', '512'],
      { input: budgetReq, encoding: 'utf8', timeout: helperTimeout },
    ),
  );
  const retBudgetR = parseArtBatch(
    runHelper(rebuilt, ['scan-artifacts', '-', '--max-retained-bytes', '512'], {
      input: budgetReq,
      encoding: 'utf8',
      timeout: helperTimeout,
    }),
  );
  assert.deepEqual(
    retBudgetC,
    retBudgetR,
    'scan-artifacts --max-retained-bytes outputs differ',
  );
  assert.equal(retBudgetC.get('kb')?.status, 'retained_too_large');

  // summarize-usage parity: telemetry counters, afterMs post-run filtering, symlink/FIFO skip
  const usageFile = path.join(tmp, 'usage-session.jsonl');
  const uSid = '99999999-9999-4999-8999-999999999901';
  const afterMs = Date.parse('2026-12-04T00:05:00.000Z');
  fs.writeFileSync(
    usageFile,
    [
      JSON.stringify({
        type: 'user',
        cwd: tmp,
        sessionId: uSid,
        timestamp: '2026-12-04T00:00:00.000Z',
      }),
      JSON.stringify({
        type: 'system',
        subtype: 'ui_telemetry',
        cwd: tmp,
        sessionId: uSid,
        timestamp: '2026-12-04T00:01:00.000Z',
        systemPayload: {
          uiEvent: {
            'event.name': 'qwen-code.api_response',
            'event.timestamp': '2026-12-04T00:01:00.000Z',
            execution_id: 'e1',
            model: 'qwen-max',
            duration_ms: 120,
            input_token_count: 100,
            output_token_count: 40,
            cached_content_token_count: 10,
            thoughts_token_count: 5,
            total_token_count: 145,
          },
        },
      }),
      JSON.stringify({
        type: 'system',
        subtype: 'ui_telemetry',
        cwd: tmp,
        sessionId: uSid,
        timestamp: '2026-12-04T00:05:00.000Z',
        systemPayload: {
          uiEvent: {
            'event.name': 'qwen-code.tool_call',
            'event.timestamp': '2026-12-04T00:05:00.000Z',
            function_name: 'edit',
            duration_ms: 10,
            success: true,
          },
        },
      }),
      JSON.stringify({
        type: 'system',
        subtype: 'ui_telemetry',
        cwd: tmp,
        sessionId: uSid,
        timestamp: '2026-12-04T00:06:00.000Z',
        systemPayload: {
          uiEvent: {
            'event.name': 'qwen-code.api_response',
            'event.timestamp': '2026-12-04T00:06:00.000Z',
            execution_id: 'e2',
            model: 'qwen-max',
            duration_ms: 80,
            input_token_count: 50,
            output_token_count: 20,
            cached_content_token_count: 0,
            thoughts_token_count: 0,
            total_token_count: 70,
          },
        },
      }),
    ].join('\n') + '\n',
  );
  const usageStdin = `${usageFile}\t${afterMs}\n${path.join(chats, `${id6}.jsonl`)}\n${path.join(chats, `${id7}.jsonl`)}\n`;
  const usageCommitted = runHelper(
    committed,
    ['summarize-usage', '--files-stdin', '--threads', '1'],
    { input: usageStdin, encoding: 'utf8', timeout: helperTimeout },
  );
  const usageRebuilt = runHelper(
    rebuilt,
    ['summarize-usage', '--files-stdin', '--threads', '1'],
    { input: usageStdin, encoding: 'utf8', timeout: helperTimeout },
  );
  assert.equal(
    usageCommitted,
    usageRebuilt,
    'committed and rebuilt summarize-usage outputs differ',
  );
  const usageEvents = usageCommitted
    .trim()
    .split('\n')
    .map((l) => JSON.parse(l));
  assert.equal(usageEvents[0]?.type, 'header');
  assert.equal(usageEvents[usageEvents.length - 1]?.type, 'done');
  const uByIdx = new Map(
    usageEvents.filter((e) => e.type === 'file').map((e) => [e.idx, e]),
  );
  assert.equal(uByIdx.get(0)?.status, 'ok');
  assert.equal(
    uByIdx.get(0)?.tools?.[0],
    0,
    'post-run tool at >= afterMs must be skipped',
  );
  assert.equal(uByIdx.get(0)?.postRunApiEvents?.length, 1);
  assert.equal(
    uByIdx.get(1)?.status,
    'skip',
    'symlink transcript must be skipped',
  );
  assert.equal(
    uByIdx.get(2)?.status,
    'skip',
    'FIFO transcript must be skipped without blocking',
  );

  // aggregate-token-ledger parity: auth normalization, non-object skip, invalid object dropped, FIFO non-blocking fallback, schema version pin, >1 MiB multi-threaded parity
  const tsSchemaSrc = fs.readFileSync(
    'packages/core/src/services/tokenUsageService.ts',
    'utf8',
  );
  const rsSchemaSrc = fs.readFileSync(
    'packages/core/vendor/session-scan/src/ledger.rs',
    'utf8',
  );
  const tsSchemaMatch = tsSchemaSrc.match(/const SCHEMA_VERSION\s*=\s*(\d+);/);
  const rsSchemaMatch = rsSchemaSrc.match(
    /const LEDGER_SCHEMA_VERSION:\s*f64\s*=\s*(\d+)\.0;/,
  );
  assert.ok(
    tsSchemaMatch && rsSchemaMatch,
    'SCHEMA_VERSION / LEDGER_SCHEMA_VERSION constants must exist',
  );
  assert.equal(
    Number(rsSchemaMatch[1]),
    Number(tsSchemaMatch[1]),
    'LEDGER_SCHEMA_VERSION in Rust must match SCHEMA_VERSION in tokenUsageService.ts',
  );

  const ledgerFile = path.join(tmp, 'token-usage-2026-12.jsonl');
  const ledgerLines = [];
  for (let i = 0; i < 4500; i += 1) {
    ledgerLines.push(
      JSON.stringify({
        schemaVersion: 1,
        id: `r-${i}`,
        executionId: `e-${i}`,
        timestamp: '2026-12-04T10:00:00.000Z',
        localDate: '2026-12-04',
        localMonth: '2026-12',
        sessionId: 's1',
        model: 'qwen-max',
        authType: i % 2 === 0 ? 'openai' : 'anthropic',
        source: 'main',
        inputTokens: 100,
        outputTokens: 20,
        cachedTokens: 0,
        thoughtsTokens: 10,
        totalTokens: 130,
        apiDurationMs: 5,
      }),
    );
  }
  ledgerLines.push('{}');
  ledgerLines.push('12345');
  ledgerLines.push('null');
  ledgerLines.push('{"schemaVersion":1,"id":"truncated');
  fs.writeFileSync(ledgerFile, ledgerLines.join('\n') + '\n');
  assert.ok(
    fs.statSync(ledgerFile).size > 1024 * 1024,
    'ledger fixture must exceed 1 MiB for parallel chunking',
  );
  const led1 = runHelper(
    rebuilt,
    [
      'aggregate-token-ledger',
      ledgerFile,
      '--since',
      '2026-12-01',
      '--threads',
      '1',
    ],
    { encoding: 'utf8', timeout: helperTimeout, maxBuffer: 32 * 1024 * 1024 },
  );
  const led4 = runHelper(
    rebuilt,
    [
      'aggregate-token-ledger',
      ledgerFile,
      '--since',
      '2026-12-01',
      '--threads',
      '4',
    ],
    { encoding: 'utf8', timeout: helperTimeout, maxBuffer: 32 * 1024 * 1024 },
  );
  const ledCommitted = runHelper(
    committed,
    [
      'aggregate-token-ledger',
      ledgerFile,
      '--since',
      '2026-12-01',
      '--threads',
      '4',
    ],
    { encoding: 'utf8', timeout: helperTimeout, maxBuffer: 32 * 1024 * 1024 },
  );
  assert.equal(
    led4,
    led1,
    'aggregate-token-ledger --threads 4 must match --threads 1 byte-for-byte',
  );
  assert.equal(
    led4,
    ledCommitted,
    'committed and rebuilt aggregate-token-ledger outputs differ',
  );
  const ledParsed = JSON.parse(led4);
  assert.equal(ledParsed.status, 'ok');
  assert.equal(ledParsed.validCount, 4500);
  assert.equal(ledParsed.dropped, 1);

  // The FIFO fixture above is mkfifo-only, so on Windows the path does not
  // exist and the helper would exit with ENOENT instead of returning fallback.
  if (isUnix) {
    const fifoLed = runHelper(
      rebuilt,
      [
        'aggregate-token-ledger',
        path.join(chats, `${id7}.jsonl`),
        '--since',
        '2026-12-01',
      ],
      { encoding: 'utf8', timeout: helperTimeout },
    );
    assert.equal(
      JSON.parse(fifoLed.trim()).status,
      'fallback',
      'aggregate-token-ledger must return fallback on FIFO without blocking',
    );
  }

  // scan-pr-commands parity: system/user extraction, JSON escaping, falsy/truthy functionResponse, trailing-comma rejection, duplicate-key & parts-object fallback, unterminated EOF, symlink/FIFO skip, and --threads 4 / default-threads parity
  const prCmdFile = path.join(tmp, 'pr-cmd.jsonl');
  fs.writeFileSync(
    prCmdFile,
    [
      JSON.stringify({
        type: 'system',
        subtype: 'slash_command',
        systemPayload: { phase: 'invocation', rawCommand: '/review 19321' },
      }),
      JSON.stringify({
        type: 'user',
        message: {
          parts: [
            {
              text: '/verify-pr #42 "quoted" \\path\nline2',
              functionResponse: null,
            },
            { text: '/review 999' },
          ],
        },
      }),
      JSON.stringify({
        type: 'user',
        message: {
          parts: [{ text: '/review 888', functionResponse: { id: '1' } }],
        },
      }),
      JSON.stringify({
        type: 'assistant',
        message: { parts: [{ text: '/review 777' }] },
      }),
      '{"type":"user","message":{"parts":[{"text":"/review 666"}]},}',
    ].join('\n') + '\n',
  );
  const prDupFile = path.join(tmp, 'pr-dup.jsonl');
  fs.writeFileSync(
    prDupFile,
    '{"type":"assistant","type":"user","message":{"parts":[{"text":"/review 1"}]}}\n',
  );
  const prPartsObjFile = path.join(tmp, 'pr-parts-obj.jsonl');
  fs.writeFileSync(
    prPartsObjFile,
    '{"type":"user","message":{"parts":{"0":{"text":"/review 122"}}}}\n',
  );
  const prExtraFiles = [];
  for (let k = 0; k < 4; k++) {
    const ef = path.join(tmp, `pr-extra-${k}.jsonl`);
    fs.writeFileSync(
      ef,
      `${JSON.stringify({ type: 'user', message: { parts: [{ text: `/review ${500 + k}` }] } })}\n`,
    );
    prExtraFiles.push(ef);
  }
  const prEofFile = path.join(tmp, 'pr-eof.jsonl');
  fs.writeFileSync(
    prEofFile,
    `${JSON.stringify({ type: 'user', message: { parts: [{ text: '/review 4001' }] } })}\n${JSON.stringify({ type: 'system', subtype: 'slash_command', systemPayload: { phase: 'invocation', rawCommand: '/verify-pr 4002' } })}`,
  );
  const prStdin = `${[prCmdFile, prDupFile, prPartsObjFile, path.join(chats, `${id6}.jsonl`), path.join(chats, `${id7}.jsonl`), ...prExtraFiles, prEofFile].join('\n')}\n`;
  const prCommitted = runHelper(
    committed,
    ['scan-pr-commands', '--files-stdin', '--threads', '1'],
    { input: prStdin, encoding: 'utf8', timeout: helperTimeout },
  );
  const prRebuilt = runHelper(
    rebuilt,
    ['scan-pr-commands', '--files-stdin', '--threads', '1'],
    { input: prStdin, encoding: 'utf8', timeout: helperTimeout },
  );
  assert.equal(
    prCommitted,
    prRebuilt,
    'committed and rebuilt scan-pr-commands --threads 1 outputs differ',
  );
  const parsePrFrames = (raw) => {
    const evs = raw
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l));
    assert.equal(evs[0]?.type, 'header');
    assert.equal(evs[evs.length - 1]?.type, 'done');
    const byIdx = new Map();
    for (const ev of evs.slice(1, -1)) {
      assert.equal(ev.type, 'file');
      assert.equal(
        byIdx.has(ev.idx),
        false,
        `duplicate scan-pr-commands idx ${ev.idx}`,
      );
      byIdx.set(ev.idx, ev);
    }
    return byIdx;
  };
  const prByIdx = parsePrFrames(prCommitted);
  assert.deepEqual(
    [...prByIdx.keys()].sort((a, b) => a - b),
    [0, 1, 2, 3, 4, 5, 6, 7, 8, 9],
  );
  assert.equal(prByIdx.get(0)?.status, 'ok');
  assert.deepEqual(prByIdx.get(0)?.prompts, [
    '/review 19321',
    '/verify-pr #42 "quoted" \\path\nline2',
  ]);
  assert.equal(
    prByIdx.get(1)?.status,
    'fallback',
    'duplicate key must escalate to fallback',
  );
  assert.equal(
    prByIdx.get(2)?.status,
    'fallback',
    'object-shaped message.parts must escalate to fallback',
  );
  assert.equal(
    prByIdx.get(3)?.status,
    'skip',
    'symlink transcript must be skipped',
  );
  assert.equal(
    prByIdx.get(4)?.status,
    'skip',
    'FIFO transcript must be skipped without blocking',
  );
  for (let k = 0; k < 4; k++) {
    assert.equal(prByIdx.get(5 + k)?.status, 'ok');
    assert.deepEqual(prByIdx.get(5 + k)?.prompts, [`/review ${500 + k}`]);
  }
  assert.equal(prByIdx.get(9)?.status, 'ok');
  assert.deepEqual(prByIdx.get(9)?.prompts, [
    '/review 4001',
    '/verify-pr 4002',
  ]);
  const prCommitted4 = runHelper(
    committed,
    ['scan-pr-commands', '--files-stdin', '--threads', '4'],
    { input: prStdin, encoding: 'utf8', timeout: helperTimeout },
  );
  const prRebuilt4 = runHelper(
    rebuilt,
    ['scan-pr-commands', '--files-stdin', '--threads', '4'],
    { input: prStdin, encoding: 'utf8', timeout: helperTimeout },
  );
  assert.deepEqual(
    parsePrFrames(prCommitted4),
    prByIdx,
    'committed scan-pr-commands --threads 4 diverges from --threads 1',
  );
  assert.deepEqual(
    parsePrFrames(prRebuilt4),
    prByIdx,
    'rebuilt scan-pr-commands --threads 4 diverges from --threads 1',
  );
  const prCommittedDefault = runHelper(
    committed,
    ['scan-pr-commands', '--files-stdin'],
    { input: prStdin, encoding: 'utf8', timeout: helperTimeout },
  );
  const prRebuiltDefault = runHelper(
    rebuilt,
    ['scan-pr-commands', '--files-stdin'],
    { input: prStdin, encoding: 'utf8', timeout: helperTimeout },
  );
  assert.deepEqual(
    parsePrFrames(prCommittedDefault),
    prByIdx,
    'committed scan-pr-commands default threads diverges from --threads 1',
  );
  assert.deepEqual(
    parsePrFrames(prRebuiltDefault),
    prByIdx,
    'rebuilt scan-pr-commands default threads diverges from --threads 1',
  );

  // scan-posted-comments parity: candidate framing, escaped-key escape hatch,
  // oversized skip with consumed accounting, offset start, and partial tail.
  const postedFiles = [
    JSON.stringify({ type: 'ui_telemetry', note: 'plain prose' }),
    JSON.stringify({
      type: 'assistant',
      message: { parts: [{ functionCall: { id: 'a' } }] },
    }),
    JSON.stringify({
      type: 'user',
      message: { parts: [{ functionCall: { id: 'b' } }] },
    }).replace('"functionCall"', '"\\u0066unctionCall"'),
    JSON.stringify({
      type: 'tool_result',
      message: { parts: [{ functionResponse: { id: 'a' } }] },
    }),
    `{"type":"ui_telemetry","pad":"${'x'.repeat(1200)}","functionCall":1}`,
    JSON.stringify({ type: 'ui_telemetry', note: 'after oversized' }),
  ];
  const postedBody = `${postedFiles.join('\n')}\n`;
  const postedPath = path.join(tmp, 'posted-comments.jsonl');
  fs.writeFileSync(postedPath, `${postedBody}{"partial":`);
  const runPosted = (bin, offset) =>
    runHelper(
      bin,
      [
        'scan-posted-comments',
        postedPath,
        '--offset',
        String(offset),
        '--max-line-bytes',
        '1024',
      ],
      { encoding: 'utf8', timeout: helperTimeout },
    );
  const postedCommitted = runPosted(committed, 0);
  const postedRebuilt = runPosted(rebuilt, 0);
  assert.equal(
    postedCommitted,
    postedRebuilt,
    'committed and rebuilt scan-posted-comments outputs differ',
  );
  const parsePosted = (raw) => {
    const frames = raw
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l));
    assert.equal(frames[0]?.version, 1);
    assert.equal(frames[0]?.type, 'header');
    assert.equal(frames[frames.length - 1]?.type, 'done');
    return {
      lines: frames.filter((f) => f.type === 'line').map((f) => f.text),
      consumed: frames[frames.length - 1]?.consumed,
    };
  };
  const postedParsed = parsePosted(postedCommitted);
  assert.equal(postedParsed.consumed, Buffer.byteLength(postedBody));
  assert.equal(postedParsed.lines.length, 3);
  assert.ok(postedParsed.lines[0].includes('functionCall'));
  assert.ok(postedParsed.lines[1].includes('\\u0066unctionCall'));
  assert.ok(postedParsed.lines[2].includes('functionResponse'));
  assert.ok(
    postedParsed.lines.every((line) => !line.includes('functionCall":1')),
    'oversized record must not be emitted',
  );
  const postedOffset = Buffer.byteLength(`${postedFiles[0]}\n`);
  const postedCommittedOffset = runPosted(committed, postedOffset);
  const postedRebuiltOffset = runPosted(rebuilt, postedOffset);
  assert.equal(
    postedCommittedOffset,
    postedRebuiltOffset,
    'committed and rebuilt scan-posted-comments offset outputs differ',
  );
  assert.deepEqual(parsePosted(postedCommittedOffset), {
    lines: postedParsed.lines,
    consumed: postedParsed.consumed - postedOffset,
  });

  // project-export parity: active-chain projection, internal-system exclusion
  // (including microcompaction and the has-message conjunct), parent stitching,
  // index-0 retention, payload/message retention, the full header shape, and every
  // fail-closed and bound status frames enumerated below, plus the at-limit and
  // matching-expectation edges.
  const peFile = path.join(tmp, 'export-transcript.jsonl');
  // Default timestamp is deliberately later than the one on e0 so firstTimestamp is
  // distinguishable from the leaf timestamp; e2/e-notif carry the stripped keys so those
  // assertions have live subjects.
  const peRec = (o) =>
    JSON.stringify({
      sessionId: id1,
      timestamp: '2026-12-03T00:00:09.000Z',
      ...o,
    });
  const peBody =
    [
      peRec({
        uuid: 'e0',
        parentUuid: null,
        timestamp: '2026-12-03T00:00:00.000Z',
        type: 'system',
        subtype: 'session_source',
        cwd: tmp,
        gitBranch: 'main',
        version: '0.29.7',
        provenance: 'internal',
        systemPayload: { sourceType: 'default' },
      }),
      peRec({
        uuid: 'e1',
        parentUuid: 'e0',
        timestamp: '2026-12-03T00:00:01.000Z',
        type: 'user',
        cwd: tmp,
        message: { role: 'user', parts: [{ text: 'hello 🚀' }] },
      }),
      peRec({
        uuid: 'dead',
        parentUuid: 'e1',
        timestamp: '2026-12-03T00:00:02.000Z',
        type: 'assistant',
        message: { role: 'model', parts: [{ text: 'abandoned branch' }] },
      }),
      peRec({
        uuid: 'e-attr',
        parentUuid: 'e1',
        timestamp: '2026-12-03T00:00:03.000Z',
        type: 'system',
        subtype: 'attribution_snapshot',
        systemPayload: { blob: 'x'.repeat(4096) },
      }),
      peRec({
        uuid: 'e-mc',
        parentUuid: 'e-attr',
        timestamp: '2026-12-03T00:00:04.000Z',
        type: 'system',
        subtype: 'microcompaction',
        systemPayload: {
          edits: [{ promptId: 'p1', replacement: 'compacted' }],
        },
      }),
      peRec({
        uuid: 'e-tel',
        parentUuid: 'e-mc',
        timestamp: '2026-12-03T00:00:05.000Z',
        type: 'system',
        subtype: 'ui_telemetry',
        systemPayload: { uiEvent: { 'event.name': 'tick' } },
      }),
      peRec({
        uuid: 'e2',
        parentUuid: 'e-tel',
        timestamp: '2026-12-03T00:00:06.000Z',
        type: 'assistant',
        cwd: tmp,
        gitBranch: 'main',
        provenance: 'real_user',
        version: '0.29.7',
        backgroundTurn: { turnId: 'bg-1' },
        message: { role: 'model', parts: [{ text: 'world' }] },
      }),
      // Internal subtype WITH a message: the has-message conjunct must keep it, not drop it.
      peRec({
        uuid: 'e-cmp',
        parentUuid: 'e2',
        timestamp: '2026-12-03T00:00:07.000Z',
        type: 'system',
        subtype: 'chat_compression',
        message: { role: 'user', parts: [{ text: 'kept' }] },
      }),
      peRec({
        uuid: 'e-notif',
        parentUuid: 'e-cmp',
        timestamp: '2026-12-03T00:00:08.000Z',
        type: 'system',
        subtype: 'notification',
        cwd: tmp,
        gitBranch: 'main',
        systemPayload: { displayText: 'done' },
      }),
      peRec({
        uuid: 'e-art',
        parentUuid: 'e-notif',
        type: 'system',
        subtype: 'session_artifact_event',
        systemPayload: { op: 'add' },
      }),
    ].join('\n') + '\n';
  fs.writeFileSync(peFile, peBody);
  const peArgs = ['project-export', peFile, '--expected-session-id', id1];
  const peCommitted = runHelper(committed, peArgs, {
    encoding: 'utf8',
    timeout: helperTimeout,
  });
  const peRebuilt = runHelper(rebuilt, peArgs, {
    encoding: 'utf8',
    timeout: helperTimeout,
  });
  assert.equal(
    peCommitted,
    peRebuilt,
    'committed and rebuilt project-export outputs differ',
  );
  const peFrames = peCommitted.trimEnd().split('\n');
  assert.equal(peFrames.length, 7, 'header + 5 emitted records + trailer');
  assert.ok(
    peFrames[0].startsWith('h\t'),
    'missing project-export header frame',
  );
  // Pin the WHOLE header: the consumer rejects it if any field is missing or mistyped.
  assert.deepEqual(
    JSON.parse(peFrames[0].slice(2)),
    {
      version: 1,
      sessionId: id1,
      firstCwd: tmp,
      firstTimestamp: '2026-12-03T00:00:00.000Z',
      excludedInternalSystemCount: 3,
      activeRecordCount: 8,
      emittedRecordCount: 5,
      fileSize: Buffer.byteLength(peBody),
    },
    'project-export header shape mismatch',
  );
  assert.equal(peFrames[6], 't\t{"status":"ok"}');
  const peRecs = peFrames.slice(1, 6).map((f) => {
    assert.ok(f.startsWith('r\t'), 'missing record frame');
    return JSON.parse(f.slice(2));
  });
  assert.deepEqual(
    peRecs.map((r) => r.uuid),
    ['e0', 'e1', 'e2', 'e-cmp', 'e-notif'],
    'off-chain branch and artifact tail must not be emitted; an internal record carrying a message must be kept',
  );
  assert.equal(peRecs[0].cwd, tmp, 'index 0 must retain cwd');
  assert.equal(peRecs[0].gitBranch, 'main', 'index 0 must retain gitBranch');
  assert.equal(
    peRecs[0].systemPayload,
    undefined,
    'index 0 internal payload must be stripped',
  );
  for (const [i, r] of peRecs.entries()) {
    assert.equal(
      r.provenance,
      undefined,
      `provenance must be stripped on record ${i}`,
    );
    assert.equal(
      r.version,
      undefined,
      `version must be stripped on record ${i}`,
    );
  }
  assert.equal(peRecs[1].cwd, undefined, 'cwd must be stripped after index 0');
  assert.equal(
    peRecs[2].cwd,
    undefined,
    'cwd must be stripped on every record after index 0',
  );
  assert.equal(
    peRecs[2].gitBranch,
    undefined,
    'gitBranch must be stripped after index 0',
  );
  assert.equal(
    peRecs[4].cwd,
    undefined,
    'cwd must be stripped on kept system records too',
  );
  assert.equal(
    peRecs[4].gitBranch,
    undefined,
    'gitBranch must be stripped on kept system records too',
  );
  assert.equal(
    peRecs[2].parentUuid,
    'e1',
    'dropped internal records must be stitched over',
  );
  assert.equal(
    peRecs[3].parentUuid,
    'e2',
    'a kept internal record stays in the parent chain',
  );
  assert.equal(peRecs[4].parentUuid, 'e-cmp');
  assert.deepEqual(peRecs[2].backgroundTurn, { turnId: 'bg-1' });
  // Retain side: the consumer needs type/sessionId/timestamp to keep a record at all.
  for (const [i, r] of peRecs.entries()) {
    assert.equal(typeof r.type, 'string', `type must survive on record ${i}`);
    assert.equal(r.sessionId, id1, `sessionId must survive on record ${i}`);
    assert.equal(
      typeof r.timestamp,
      'string',
      `timestamp must survive on record ${i}`,
    );
  }
  assert.equal(peRecs[1].type, 'user');
  assert.equal(peRecs[2].type, 'assistant');
  assert.equal(peRecs[4].type, 'system');
  assert.equal(peRecs[0].timestamp, '2026-12-03T00:00:00.000Z');
  assert.equal(peRecs[4].timestamp, '2026-12-03T00:00:08.000Z');
  assert.deepEqual(
    peRecs[4].systemPayload,
    { displayText: 'done' },
    'kept system records must retain their payload',
  );
  // message is the primary payload and survives only via the catch-all arm.
  assert.deepEqual(
    peRecs[1].message,
    { role: 'user', parts: [{ text: 'hello 🚀' }] },
    'user message payload must survive projection',
  );
  assert.deepEqual(
    peRecs[2].message,
    { role: 'model', parts: [{ text: 'world' }] },
    'assistant message payload must survive projection',
  );
  assert.deepEqual(
    peRecs[3].message,
    { role: 'user', parts: [{ text: 'kept' }] },
    'the message that kept an internal record must survive',
  );

  // A droppable-internal subtype whose timestamp is present but malformed must be kept
  // verbatim: the timestamp_valid_or_absent conjunct is what keeps it.
  const peBadTsFile = path.join(tmp, 'export-bad-timestamp.jsonl');
  fs.writeFileSync(
    peBadTsFile,
    [
      peRec({
        uuid: 't0',
        parentUuid: null,
        timestamp: '2026-12-03T00:00:00.000Z',
        type: 'user',
        message: { role: 'user', parts: [{ text: 'before' }] },
      }),
      peRec({
        uuid: 't1',
        parentUuid: 't0',
        timestamp: '2026-12-03 00:00:04',
        type: 'system',
        subtype: 'ui_telemetry',
        systemPayload: { uiEvent: { 'event.name': 'badts' } },
      }),
      peRec({
        uuid: 't2',
        parentUuid: 't1',
        timestamp: '2026-12-03T00:00:05.000Z',
        type: 'user',
        message: { role: 'user', parts: [{ text: 'after' }] },
      }),
    ].join('\n') + '\n',
  );
  const peBadTsArgs = [
    'project-export',
    peBadTsFile,
    '--expected-session-id',
    id1,
  ];
  const peBadTsC = runHelper(committed, peBadTsArgs, {
    encoding: 'utf8',
    timeout: helperTimeout,
  });
  const peBadTsR = runHelper(rebuilt, peBadTsArgs, {
    encoding: 'utf8',
    timeout: helperTimeout,
  });
  assert.equal(
    peBadTsC,
    peBadTsR,
    'committed and rebuilt malformed-timestamp project-export outputs differ',
  );
  const peBadTsFrames = peBadTsC.trimEnd().split('\n');
  assert.equal(
    JSON.parse(peBadTsFrames[0].slice(2)).excludedInternalSystemCount,
    0,
    'a malformed-timestamp internal record must not be excluded',
  );
  const peBadTsRecs = peBadTsFrames
    .slice(1, -1)
    .map((f) => JSON.parse(f.slice(2)));
  assert.deepEqual(
    peBadTsRecs.map((r) => r.uuid),
    ['t0', 't1', 't2'],
    'the malformed-timestamp record must be kept verbatim',
  );
  assert.deepEqual(
    peBadTsRecs[1].systemPayload,
    { uiEvent: { 'event.name': 'badts' } },
    'kept malformed-timestamp record must retain its payload',
  );
  assert.equal(
    peBadTsRecs[2].parentUuid,
    't1',
    'the chain must not be re-stitched around a kept record',
  );

  // Index 0 whose subtype is KEPT (not droppable): its payload must survive, so the
  // is_droppable_internal_system conjunct of the strip arm is actually exercised.
  const peKeepFile = path.join(tmp, 'export-kept-root.jsonl');
  fs.writeFileSync(
    peKeepFile,
    [
      peRec({
        uuid: 'k0',
        parentUuid: null,
        timestamp: '2026-12-03T00:00:00.000Z',
        type: 'system',
        subtype: 'notification',
        cwd: tmp,
        gitBranch: 'main',
        version: '0.29.7',
        provenance: 'internal',
        systemPayload: { displayText: 'x' },
      }),
      peRec({
        uuid: 'k1',
        parentUuid: 'k0',
        timestamp: '2026-12-03T00:00:01.000Z',
        type: 'user',
        message: { role: 'user', parts: [{ text: 'after kept root' }] },
      }),
    ].join('\n') + '\n',
  );
  const peKeepArgs = [
    'project-export',
    peKeepFile,
    '--expected-session-id',
    id1,
  ];
  const peKeepC = runHelper(committed, peKeepArgs, {
    encoding: 'utf8',
    timeout: helperTimeout,
  });
  const peKeepR = runHelper(rebuilt, peKeepArgs, {
    encoding: 'utf8',
    timeout: helperTimeout,
  });
  assert.equal(
    peKeepC,
    peKeepR,
    'committed and rebuilt kept-root project-export outputs differ',
  );
  const peKeepFrames = peKeepC.trimEnd().split('\n');
  assert.equal(
    peKeepFrames.length,
    4,
    'header + 2 records + trailer for the kept-root fixture',
  );
  const peKeepRecs = peKeepFrames
    .slice(1, 3)
    .map((f) => JSON.parse(f.slice(2)));
  assert.deepEqual(
    peKeepRecs[0].systemPayload,
    { displayText: 'x' },
    'kept index-0 payload must survive',
  );
  assert.equal(peKeepRecs[0].cwd, tmp, 'kept index-0 must still retain cwd');
  assert.equal(
    peKeepRecs[0].gitBranch,
    'main',
    'kept index-0 must still retain gitBranch',
  );
  assert.equal(
    peKeepRecs[0].provenance,
    undefined,
    'kept index-0 must still strip provenance',
  );
  assert.equal(
    peKeepRecs[0].version,
    undefined,
    'kept index-0 must still strip version',
  );

  // Each shape pins the WHOLE status frame, not a substring: the consumer switches on status.
  const peShape = (name, content, extraArgs, expectFrame, expectSid = id1) => {
    const f = path.join(tmp, `pe-${name}.jsonl`);
    fs.writeFileSync(f, content);
    const a = [
      'project-export',
      f,
      '--expected-session-id',
      expectSid,
      ...extraArgs,
    ];
    const c = runHelper(committed, a, {
      encoding: 'utf8',
      timeout: helperTimeout,
    });
    const r = runHelper(rebuilt, a, {
      encoding: 'utf8',
      timeout: helperTimeout,
    });
    assert.equal(
      c,
      r,
      `committed and rebuilt project-export ${name} outputs differ`,
    );
    assert.ok(
      c.startsWith('s\t'),
      `project-export ${name} must emit a status frame; got ${c.slice(0, 200)}`,
    );
    assert.deepEqual(
      JSON.parse(c.slice(2)),
      expectFrame,
      `project-export ${name} status frame mismatch`,
    );
  };
  const peOne = peRec({ uuid: 'u1', parentUuid: null, type: 'user' });
  peShape(
    'unknown',
    peRec({
      uuid: 'u1',
      parentUuid: null,
      type: 'system',
      subtype: 'future_unknown_subtype',
    }) + '\n',
    [],
    { status: 'fallback', reason: 'unknown_subtype' },
  );
  peShape(
    'gap',
    peRec({ uuid: 'u2', parentUuid: 'missing', type: 'user' }) + '\n',
    [],
    { status: 'fallback', reason: 'history_gap' },
  );
  peShape('dup', peOne + '\n' + peOne + '\n', [], {
    status: 'fallback',
    reason: 'duplicate_uuid',
  });
  peShape('glued', peOne + peOne + '\n', [], {
    status: 'fallback',
    reason: 'invalid_json',
  });
  peShape(
    'sidmismatch',
    peOne + '\n',
    [],
    { status: 'fallback', reason: 'session_id_mismatch' },
    '11111111-1111-4111-8111-111111111999',
  );
  peShape('toolarge', peOne + '\n', ['--max-bytes', '10'], {
    status: 'too_large',
    measuredBytes: Buffer.byteLength(peOne + '\n'),
  });
  peShape('linetoolarge', peOne + '\n', ['--max-line-bytes', '16'], {
    status: 'line_too_large',
    measuredBytes: Buffer.byteLength(peOne),
  });
  peShape('changed', peOne + '\n', ['--expected-size', '999999'], {
    status: 'changed',
  });
  peShape('empty', '', [], { status: 'empty' });
  // The other two `empty` write sites: pass 1 yielding no records from a
  // non-empty file, and no conversation leaf because every record is
  // non-conversation. Reclassifying either to `fallback` keeps both builds
  // byte-equal, so only the frame assertion can catch it.
  peShape('blank', '\n', [], { status: 'empty' });
  peShape(
    'artonly',
    peRec({
      uuid: 'a1',
      parentUuid: null,
      type: 'system',
      subtype: 'session_artifact_event',
      systemPayload: { op: 'add' },
    }) + '\n',
    [],
    { status: 'empty' },
  );
  peShape(
    'unknowntype',
    peRec({ uuid: 'u1', parentUuid: null, type: 'bogus_type' }) + '\n',
    [],
    { status: 'fallback', reason: 'unknown_type' },
  );
  peShape(
    'mixedsid',
    peOne +
      '\n' +
      peRec({
        uuid: 'u2',
        parentUuid: 'u1',
        type: 'user',
        sessionId: '11111111-1111-4111-8111-111111111999',
      }) +
      '\n',
    [],
    { status: 'fallback', reason: 'mixed_session_ids' },
  );
  peShape(
    'cycle',
    peRec({ uuid: 'c1', parentUuid: 'c2', type: 'user' }) +
      '\n' +
      peRec({ uuid: 'c2', parentUuid: 'c1', type: 'user' }) +
      '\n',
    [],
    { status: 'fallback', reason: 'parent_cycle' },
  );
  peShape(
    'badcwd',
    peRec({ uuid: 'u1', parentUuid: null, type: 'user', cwd: 123 }) + '\n',
    [],
    { status: 'fallback', reason: 'invalid_first_cwd' },
  );
  peShape(
    'nots',
    peRec({
      uuid: 'u1',
      parentUuid: null,
      type: 'user',
      timestamp: undefined,
    }) + '\n',
    [],
    { status: 'fallback', reason: 'missing_first_timestamp' },
  );
  const peBadIdent =
    '{"uuid":"\\ud800","parentUuid":null,"sessionId":"' +
    id1 +
    '","timestamp":"2026-12-03T00:00:09.000Z","type":"user"}';
  peShape('badident', peBadIdent + '\n', [], {
    status: 'fallback',
    reason: 'invalid_identity',
  });
  const peUtf8File = path.join(tmp, 'pe-invalid-utf8.jsonl');
  fs.writeFileSync(
    peUtf8File,
    Buffer.from([
      0x7b, 0x22, 0x75, 0x75, 0x69, 0x64, 0x22, 0x3a, 0x22, 0xff, 0x22, 0x7d,
      0x0a,
    ]),
  );
  const peUtf8Args = [
    'project-export',
    peUtf8File,
    '--expected-session-id',
    id1,
  ];
  const peUtf8C = runHelper(committed, peUtf8Args, {
    encoding: 'utf8',
    timeout: helperTimeout,
  });
  const peUtf8R = runHelper(rebuilt, peUtf8Args, {
    encoding: 'utf8',
    timeout: helperTimeout,
  });
  assert.equal(
    peUtf8C,
    peUtf8R,
    'committed and rebuilt invalid-utf8 project-export outputs differ',
  );
  assert.deepEqual(
    JSON.parse(peUtf8C.slice(2)),
    { status: 'fallback', reason: 'invalid_utf8' },
    'invalid UTF-8 must fail closed',
  );

  // Both byte bounds are strict >, so a transcript exactly at each limit must still export.
  const peEdgeFile = path.join(tmp, 'pe-edge.jsonl');
  fs.writeFileSync(peEdgeFile, peOne + '\n');
  const peEdgeArgs = [
    'project-export',
    peEdgeFile,
    '--expected-session-id',
    id1,
    '--max-bytes',
    String(Buffer.byteLength(peOne + '\n')),
    '--max-line-bytes',
    String(Buffer.byteLength(peOne)),
  ];
  const peEdgeC = runHelper(committed, peEdgeArgs, {
    encoding: 'utf8',
    timeout: helperTimeout,
  });
  const peEdgeR = runHelper(rebuilt, peEdgeArgs, {
    encoding: 'utf8',
    timeout: helperTimeout,
  });
  assert.equal(
    peEdgeC,
    peEdgeR,
    'committed and rebuilt at-limit project-export outputs differ',
  );
  assert.ok(
    peEdgeC.startsWith('h\t'),
    'transcript exactly at both byte limits must still export',
  );
  // peOne carries no cwd, so this pins the null arm of firstCwd (not "" and not omitted).
  assert.equal(
    JSON.parse(peEdgeC.split('\n')[0].slice(2)).firstCwd,
    null,
    'header firstCwd must be null when the first record has no cwd',
  );
  assert.equal(
    peEdgeC.trimEnd().split('\n').pop(),
    't\t{"status":"ok"}',
    'at-limit export must finish ok',
  );

  // dev/ino/size are compared independently: each mismatch case isolates one field, and a
  // matching case must project — otherwise "any expectation supplied => changed" passes too.
  const peIdFile = path.join(tmp, 'pe-identity.jsonl');
  fs.writeFileSync(peIdFile, peOne + '\n');
  const peSt = fs.statSync(peIdFile);
  for (const [name, extra, expectStatus] of [
    [
      'devonly',
      [
        '--expected-dev',
        String(peSt.dev + 1),
        '--expected-ino',
        String(peSt.ino),
      ],
      'changed',
    ],
    [
      'inoonly',
      [
        '--expected-dev',
        String(peSt.dev),
        '--expected-ino',
        String(peSt.ino + 1),
      ],
      'changed',
    ],
    [
      'match',
      [
        '--expected-dev',
        String(peSt.dev),
        '--expected-ino',
        String(peSt.ino),
        '--expected-size',
        String(peSt.size),
      ],
      'ok',
    ],
  ]) {
    const a = [
      'project-export',
      peIdFile,
      '--expected-session-id',
      id1,
      ...extra,
    ];
    const c = runHelper(committed, a, {
      encoding: 'utf8',
      timeout: helperTimeout,
    });
    const r = runHelper(rebuilt, a, {
      encoding: 'utf8',
      timeout: helperTimeout,
    });
    assert.equal(
      c,
      r,
      `committed and rebuilt project-export ${name} outputs differ`,
    );
    // The helper's dev/ino identity comparison is cfg(unix), so Windows cannot
    // report `changed` for those two cases. Binary-vs-binary parity above still
    // covers them on every platform.
    const devInoCase = name === 'devonly' || name === 'inoonly';
    if (expectStatus === 'changed' && (isUnix || !devInoCase)) {
      assert.ok(
        c.startsWith('s\t'),
        `project-export ${name} must emit a status frame`,
      );
      assert.deepEqual(
        JSON.parse(c.slice(2)),
        { status: 'changed' },
        `project-export ${name} must report changed`,
      );
    } else if (expectStatus !== 'changed') {
      assert.ok(
        c.startsWith('h\t'),
        `project-export ${name} with matching expectations must project`,
      );
      assert.equal(
        c.trimEnd().split('\n').pop(),
        't\t{"status":"ok"}',
        `project-export ${name} must finish ok`,
      );
    }
  }

  // A record with no parentUuid key at all is a distinct invalid_identity site from a
  // lone surrogate inside uuid; without this the missing-key arm is unpinned.
  peShape(
    'noparent',
    '{"uuid":"u1","sessionId":"' +
      id1 +
      '","timestamp":"2026-12-03T00:00:09.000Z","type":"user"}\n',
    [],
    { status: 'fallback', reason: 'invalid_identity' },
  );
  // ENOTDIR: a path whose parent component is a regular file. open_regular_nofollow
  // routes this to open_error, not not_regular, and the consumer forwards the reason.
  const peEnotdirArgs = [
    'project-export',
    path.join(peFile, 'child'),
    '--expected-session-id',
    id1,
  ];
  const peEnotdirC = runHelper(committed, peEnotdirArgs, {
    encoding: 'utf8',
    timeout: helperTimeout,
  });
  const peEnotdirR = runHelper(rebuilt, peEnotdirArgs, {
    encoding: 'utf8',
    timeout: helperTimeout,
  });
  assert.equal(
    peEnotdirC,
    peEnotdirR,
    'committed and rebuilt ENOTDIR project-export outputs differ',
  );
  // The reason comes from the OS error kind: Unix reports ENOTDIR (→ Fallback →
  // open_error) while Windows maps this path to NotFound (→ Skip), so only the
  // Unix mapping is pinned here. The equality above still covers both platforms.
  if (isUnix) {
    assert.deepEqual(
      JSON.parse(peEnotdirC.slice(2)),
      { status: 'fallback', reason: 'open_error' },
      'an unopenable transcript must report open_error',
    );
  }
  if (isUnix) {
    const peLink = path.join(tmp, 'pe-symlink.jsonl');
    fs.symlinkSync(peFile, peLink);
    const peLinkArgs = ['project-export', peLink, '--expected-session-id', id1];
    const peLinkC = runHelper(committed, peLinkArgs, {
      encoding: 'utf8',
      timeout: helperTimeout,
    });
    const peLinkR = runHelper(rebuilt, peLinkArgs, {
      encoding: 'utf8',
      timeout: helperTimeout,
    });
    assert.equal(
      peLinkC,
      peLinkR,
      'committed and rebuilt project-export symlink outputs differ',
    );
    assert.ok(
      peLinkC.startsWith('s\t'),
      'symlinked transcript must emit a status frame',
    );
    assert.deepEqual(
      JSON.parse(peLinkC.slice(2)),
      { status: 'fallback', reason: 'not_regular' },
      'symlinked transcript must fall back as not_regular, not be read',
    );
  }

  // project-export parity: active-chain projection, identity/size guards, byte budgets.
  const expId = '33333333-3333-4333-8333-333333333301';
  const expPath = path.join(tmp, `${expId}.jsonl`);
  fs.writeFileSync(
    expPath,
    [
      JSON.stringify({
        uuid: 'u1',
        parentUuid: null,
        sessionId: expId,
        cwd: tmp,
        timestamp: '2026-12-09T00:00:00.000Z',
        version: '0.29.7',
        type: 'user',
        message: { role: 'user', parts: [{ text: 'export parity' }] },
      }),
      JSON.stringify({
        uuid: 'a1',
        parentUuid: 'u1',
        sessionId: expId,
        cwd: tmp,
        timestamp: '2026-12-09T00:00:01.000Z',
        version: '0.29.7',
        type: 'assistant',
        message: { role: 'model', parts: [{ text: 'reply' }] },
      }),
      JSON.stringify({
        uuid: 't1',
        parentUuid: 'a1',
        sessionId: expId,
        cwd: tmp,
        timestamp: '2026-12-09T00:00:02.000Z',
        version: '0.29.7',
        type: 'system',
        subtype: 'ui_telemetry',
        systemPayload: { uiEvent: { 'event.name': 'qwen-code.api_response' } },
      }),
    ].join('\n') + '\n',
  );
  const expSize = fs.statSync(expPath).size;
  const expRaw = (bin, args) => {
    try {
      return {
        status: 0,
        stdout: runHelper(bin, args, {
          encoding: 'utf8',
          timeout: helperTimeout,
        }),
        stderr: '',
      };
    } catch (e) {
      return {
        status: e.status ?? null,
        stdout: e.stdout ?? '',
        stderr: String(e.stderr ?? '').replace(/qwen-session-scan/g, 'helper'),
      };
    }
  };
  const expVariants = [
    ['project-export', expPath],
    [
      'project-export',
      expPath,
      '--expected-session-id',
      expId,
      '--expected-size',
      String(expSize),
    ],
    ['project-export', expPath, '--expected-session-id', 'mismatch'],
    ['project-export', expPath, '--expected-size', String(expSize + 1)],
    ['project-export', expPath, '--max-bytes', '64'],
    ['project-export', expPath, '--max-line-bytes', '32'],
  ];
  for (const args of expVariants) {
    assert.deepEqual(
      expRaw(committed, args),
      expRaw(rebuilt, args),
      `project-export parity diverges for ${args.slice(2).join(' ')}`,
    );
  }
  const expOk = expRaw(committed, [
    'project-export',
    expPath,
    '--expected-session-id',
    expId,
    '--expected-size',
    String(expSize),
  ]);
  assert.equal(expOk.status, 0, 'project-export happy path must exit 0');
  assert.ok(
    expOk.stdout.includes('export parity'),
    'active-chain user text must survive export',
  );
  assert.ok(
    !expOk.stdout.includes('ui_telemetry'),
    'internal telemetry must be stripped from export',
  );

  // scan-prompt-time parity: active-chain/rewind/reanchor, offset normalization, SHA-256, Bloom, managed/empty/mismatch/fallback/symlink/FIFO, budgets, and >=4 MiB MT parity
  const ptDir = path.join(tmp, 'pt-chats');
  fs.mkdirSync(ptDir);
  const ptId1 = '33333333-3333-4333-8333-333333333301';
  const ptPath1 = path.join(ptDir, `${ptId1}.jsonl`);
  const ptContent1 =
    [
      JSON.stringify({
        uuid: 'u1',
        parentUuid: null,
        sessionId: ptId1,
        cwd: tmp,
        type: 'user',
        timestamp: '2026-12-09T10:00:00+08:00',
      }),
      JSON.stringify({
        uuid: 'a1',
        parentUuid: 'u1',
        sessionId: ptId1,
        cwd: tmp,
        type: 'assistant',
        timestamp: '2026-12-09T02:00:05.000Z',
      }),
      JSON.stringify({
        uuid: 'u-aband',
        parentUuid: 'a1',
        sessionId: ptId1,
        cwd: tmp,
        type: 'user',
        timestamp: '2026-12-09T05:00:00.000Z',
      }),
      JSON.stringify({
        uuid: 'a2',
        parentUuid: 'a1',
        sessionId: ptId1,
        cwd: tmp,
        type: 'assistant',
        timestamp: '2026-12-09T02:01:00.000Z',
      }),
      JSON.stringify({
        uuid: 't1',
        parentUuid: 'a2',
        sessionId: ptId1,
        cwd: tmp,
        type: 'system',
        subtype: 'custom_title',
        timestamp: '2026-12-09T02:02:00.000Z',
      }),
    ].join('\n') + '\n';
  fs.writeFileSync(ptPath1, ptContent1);
  const ptIdManaged = '33333333-3333-4333-8333-333333333302';
  const ptPathManaged = path.join(ptDir, `${ptIdManaged}.jsonl`);
  fs.writeFileSync(
    ptPathManaged,
    [
      JSON.stringify({
        uuid: 'h1',
        parentUuid: null,
        sessionId: ptIdManaged,
        cwd: tmp,
        type: 'system',
        subtype: 'managed_session_header_v1',
      }),
      JSON.stringify({
        uuid: 'u1',
        parentUuid: 'h1',
        sessionId: ptIdManaged,
        cwd: tmp,
        type: 'user',
        timestamp: '2026-12-09T01:00:00.000Z',
      }),
    ].join('\n') + '\n',
  );
  const ptIdMis = '33333333-3333-4333-8333-333333333303';
  const ptPathMis = path.join(ptDir, `${ptIdMis}.jsonl`);
  fs.writeFileSync(
    ptPathMis,
    JSON.stringify({
      uuid: 'u1',
      parentUuid: null,
      sessionId: 'other-sid',
      cwd: tmp,
      type: 'user',
      timestamp: '2026-12-09T01:00:00.000Z',
    }) + '\n',
  );
  const ptPathEmpty = path.join(ptDir, 'empty.jsonl');
  fs.writeFileSync(ptPathEmpty, '\n');
  const ptReqLines =
    [
      {
        key: 'ok',
        path: ptPath1,
        expectedSessionId: ptId1,
        expectedSize: Buffer.byteLength(ptContent1),
      },
      {
        key: 'managed',
        path: ptPathManaged,
        expectedSessionId: ptIdManaged,
        expectedSize: fs.statSync(ptPathManaged).size,
      },
      {
        key: 'mismatch',
        path: ptPathMis,
        expectedSessionId: ptIdMis,
        expectedSize: fs.statSync(ptPathMis).size,
      },
      {
        key: 'empty',
        path: ptPathEmpty,
        expectedSessionId: ptId1,
        expectedSize: fs.statSync(ptPathEmpty).size,
      },
      {
        key: 'glued',
        path: artPath2,
        expectedSessionId: artId2,
        expectedSize: fs.statSync(artPath2).size,
      },
      {
        key: 'sym',
        path: artSym,
        expectedSessionId: artId1,
        expectedSize: fs.statSync(artPath1).size,
      },
      {
        key: 'fifo',
        path: artFifo,
        expectedSessionId: artId1,
        expectedSize: 10,
      },
    ]
      .map((r) => JSON.stringify(r))
      .join('\n') + '\n';
  const ptCommittedMap = parseArtBatch(
    runHelper(committed, ['scan-prompt-time', '-'], {
      input: ptReqLines,
      encoding: 'utf8',
      timeout: helperTimeout,
    }),
  );
  const ptRebuiltMap = parseArtBatch(
    runHelper(rebuilt, ['scan-prompt-time', '-'], {
      input: ptReqLines,
      encoding: 'utf8',
      timeout: helperTimeout,
    }),
  );
  assert.deepEqual(
    ptCommittedMap,
    ptRebuiltMap,
    'committed and rebuilt scan-prompt-time outputs differ',
  );
  assert.equal(ptCommittedMap.get('ok')?.status, 'ok');
  assert.equal(
    ptCommittedMap.get('ok')?.lastUserPromptAt,
    '2026-12-09T02:00:00.000Z',
  );
  assert.equal(ptCommittedMap.get('ok')?.leafUuid, 'a2');
  assert.equal(ptCommittedMap.get('ok')?.anchorLeafUuid, 't1');
  assert.equal(
    ptCommittedMap.get('ok')?.prefixSha256,
    crypto.createHash('sha256').update(ptContent1).digest('hex'),
  );
  assert.equal(ptCommittedMap.get('ok')?.prefixUuidBloom?.count, 5);
  assert.equal(ptCommittedMap.get('managed')?.status, 'managed');
  assert.equal(ptCommittedMap.get('mismatch')?.status, 'session_mismatch');
  assert.equal(ptCommittedMap.get('empty')?.status, 'empty');
  assert.equal(ptCommittedMap.get('glued')?.status, 'fallback');
  // Both fixtures are created only on Unix; on Windows the paths do not exist,
  // so these would assert missing-file handling rather than symlink/FIFO refusal.
  if (isUnix) {
    assert.equal(ptCommittedMap.get('sym')?.status, 'fallback');
    assert.equal(ptCommittedMap.get('fifo')?.status, 'fallback');
  }

  const ptBudgetReq =
    JSON.stringify({
      key: 'kb',
      path: ptPath1,
      expectedSessionId: ptId1,
      expectedSize: Buffer.byteLength(ptContent1),
    }) + '\n';
  assert.equal(
    parseArtBatch(
      runHelper(rebuilt, ['scan-prompt-time', '-', '--max-line-bytes', '32'], {
        input: ptBudgetReq,
        encoding: 'utf8',
        timeout: helperTimeout,
      }),
    ).get('kb')?.status,
    'line_too_large',
  );
  assert.equal(
    parseArtBatch(
      runHelper(
        rebuilt,
        ['scan-prompt-time', '-', '--max-index-bytes', '512'],
        { input: ptBudgetReq, encoding: 'utf8', timeout: helperTimeout },
      ),
    ).get('kb')?.status,
    'index_too_large',
  );

  const ptMtId = '33333333-3333-4333-8333-333333333309';
  const ptMtPath = path.join(ptDir, `${ptMtId}.jsonl`);
  const ptPad = 'x'.repeat(8 * 1024);
  const ptMtLines = [];
  for (let k = 0; k < 560; k += 1) {
    ptMtLines.push(
      JSON.stringify({
        uuid: `r-${k}`,
        parentUuid: k === 0 ? null : `r-${k - 1}`,
        sessionId: ptMtId,
        cwd: tmp,
        type: k % 100 === 0 ? 'user' : 'assistant',
        timestamp: `2026-12-09T01:${String(Math.floor(k / 60)).padStart(2, '0')}:${String(k % 60).padStart(2, '0')}.000Z`,
        pad: ptPad,
      }),
    );
  }
  const ptMtContent = ptMtLines.join('\n') + '\n';
  fs.writeFileSync(ptMtPath, ptMtContent);
  assert.ok(
    Buffer.byteLength(ptMtContent) > 4 * 1024 * 1024,
    'ptMtPath must exceed 4 MiB',
  );
  const ptMtReq =
    JSON.stringify({
      key: 'mt',
      path: ptMtPath,
      expectedSessionId: ptMtId,
      expectedSize: Buffer.byteLength(ptMtContent),
    }) + '\n';
  const ptMt1 = parseArtBatch(
    runHelper(rebuilt, ['scan-prompt-time', '-', '--threads', '1'], {
      input: ptMtReq,
      encoding: 'utf8',
      timeout: helperTimeout,
    }),
  );
  const ptMt4 = parseArtBatch(
    runHelper(rebuilt, ['scan-prompt-time', '-', '--threads', '4'], {
      input: ptMtReq,
      encoding: 'utf8',
      timeout: helperTimeout,
    }),
  );
  const ptMtCommitted4 = parseArtBatch(
    runHelper(committed, ['scan-prompt-time', '-', '--threads', '4'], {
      input: ptMtReq,
      encoding: 'utf8',
      timeout: helperTimeout,
    }),
  );
  assert.deepEqual(
    ptMt4,
    ptMt1,
    'scan-prompt-time --threads 4 must match --threads 1',
  );
  assert.deepEqual(
    ptMtCommitted4,
    ptMt4,
    'committed and rebuilt scan-prompt-time MT outputs differ',
  );
  assert.equal(ptMt4.get('mt')?.status, 'ok');

  let wrongFlagCode = 0;
  try {
    runHelper(rebuilt, ['scan-artifacts', '-', '--max-index-bytes', '1024'], {
      input: '',
      stdio: 'pipe',
      timeout: helperTimeout,
    });
  } catch (e) {
    wrongFlagCode = e.status;
  }
  assert.equal(
    wrongFlagCode,
    2,
    '--max-index-bytes on scan-artifacts must exit 2',
  );

  // scan-catalog 5-bit sidecarMask + dir-fingerprint parity
  const w10Dir = path.join(tmp, 'w10-chats');
  fs.mkdirSync(w10Dir);
  const w10None = '44444444-4444-4444-8444-444444444400';
  const w10All = '44444444-4444-4444-8444-444444444401';
  const w10Snap = '44444444-4444-4444-8444-444444444402';
  for (const sid of [w10None, w10All, w10Snap]) {
    fs.writeFileSync(
      path.join(w10Dir, `${sid}.jsonl`),
      JSON.stringify({
        type: 'user',
        cwd: tmp,
        sessionId: sid,
        timestamp: '2026-12-12T00:00:00.000Z',
        message: { role: 'user', parts: [{ text: 'hi' }] },
      }) + '\n',
    );
  }
  fs.writeFileSync(path.join(w10Dir, `${w10All}.pr.json`), '[]');
  fs.writeFileSync(path.join(w10Dir, `${w10All}.worktree.json`), '{}');
  fs.writeFileSync(path.join(w10Dir, `${w10All}.artifacts.json`), '{}');
  fs.writeFileSync(path.join(w10Dir, `${w10All}.goal.json`), '{}');
  fs.writeFileSync(path.join(w10Dir, `${w10All}.ledger.jsonl`), '{}\n');
  fs.writeFileSync(
    path.join(w10Dir, `${w10Snap}.1700000000000.12.worktree-snapshot.tar.gz`),
    '',
  );
  fs.writeFileSync(path.join(w10Dir, `${w10None}.title.json`), '{}');

  const w10CatCommitted = runHelper(committed, ['scan-catalog', w10Dir], {
    encoding: 'utf8',
    timeout: helperTimeout,
  });
  const w10CatRebuilt = runHelper(rebuilt, ['scan-catalog', w10Dir], {
    encoding: 'utf8',
    timeout: helperTimeout,
  });
  assert.equal(
    w10CatCommitted,
    w10CatRebuilt,
    'committed and rebuilt scan-catalog sidecarMask outputs differ',
  );
  const w10Entries = new Map(
    JSON.parse(w10CatCommitted).entries.map((e) => [e.name, e]),
  );
  assert.equal(w10Entries.get(`${w10None}.jsonl`)?.sidecarMask, 0);
  assert.equal(w10Entries.get(`${w10All}.jsonl`)?.sidecarMask, 31);
  assert.equal(w10Entries.get(`${w10Snap}.jsonl`)?.sidecarMask, 2);

  const fpCommitted = runHelper(
    committed,
    ['dir-fingerprint', w10Dir, '--threads', '2'],
    { encoding: 'utf8', timeout: helperTimeout },
  );
  const fpRebuilt = runHelper(
    rebuilt,
    ['dir-fingerprint', w10Dir, '--threads', '2'],
    { encoding: 'utf8', timeout: helperTimeout },
  );
  // dir-fingerprint is cfg(unix): the Windows build answers with a single
  // `unsupported` frame instead of NDJSON, so pin that shape there and keep the
  // entry-level parity assertions on Unix.
  if (!isUnix) {
    for (const [label, text] of [
      ['committed', fpCommitted],
      ['rebuilt', fpRebuilt],
    ]) {
      assert.deepEqual(
        JSON.parse(text.trim()),
        { version: 1, kind: 'unsupported' },
        `dir-fingerprint ${label} must report unsupported on Windows`,
      );
    }
  } else {
    // dir-fingerprint is NDJSON: a header line plus one tuple per line.
    const parseFingerprint = (text) => {
      const lines = text.split('\n').filter((l) => l.trim() !== '');
      const header = JSON.parse(lines[0]);
      const entries = lines.slice(1).map((l) => JSON.parse(l));
      assert.equal(
        entries.length,
        header.entryCount,
        'dir-fingerprint entryCount does not match the emitted tuple lines',
      );
      return { header, entries };
    };
    const fpParsed = parseFingerprint(fpCommitted);
    const fpRebuiltParsed = parseFingerprint(fpRebuilt);
    assert.equal(fpParsed.header.version, 1);
    assert.equal(fpParsed.header.kind, 'fingerprinted');
    assert.deepEqual(
      [...fpParsed.entries].sort((a, b) => a[0].localeCompare(b[0])),
      [...fpRebuiltParsed.entries].sort((a, b) => a[0].localeCompare(b[0])),
      'committed and rebuilt dir-fingerprint entries differ',
    );
    // This lane has no built TS, so it must not grow a third hand-synced copy of
    // the relevance predicate. Rust against the live exported JS predicate over a
    // generated filename matrix is pinned by the TS suite instead.
    assert.ok(
      fpParsed.entries.length > 0,
      'dir-fingerprint emitted no entries',
    );
  }

  // select-restore & select-transcript-page parity across rebuilt/committed and 1T/4T
  const selSize = Buffer.byteLength(ptMtContent);
  const selRestoreArgs1 = [
    'select-restore',
    ptMtPath,
    '--session-id',
    ptMtId,
    '--snapshot-size',
    String(selSize),
    '--replay-kind',
    'recent',
    '--replay-limit',
    '25',
    '--threads',
    '1',
  ];
  const selRestoreArgs4 = [
    'select-restore',
    ptMtPath,
    '--session-id',
    ptMtId,
    '--snapshot-size',
    String(selSize),
    '--replay-kind',
    'recent',
    '--replay-limit',
    '25',
    '--threads',
    '4',
  ];
  const selRestoreRebuilt1 = runHelper(rebuilt, selRestoreArgs1, {
    encoding: 'utf8',
    timeout: helperTimeout,
    maxBuffer: 16 * 1024 * 1024,
  });
  const selRestoreRebuilt4 = runHelper(rebuilt, selRestoreArgs4, {
    encoding: 'utf8',
    timeout: helperTimeout,
    maxBuffer: 16 * 1024 * 1024,
  });
  const selRestoreCommitted4 = runHelper(committed, selRestoreArgs4, {
    encoding: 'utf8',
    timeout: helperTimeout,
    maxBuffer: 16 * 1024 * 1024,
  });
  assert.equal(
    selRestoreRebuilt4,
    selRestoreRebuilt1,
    'select-restore --threads 4 must match --threads 1 byte-for-byte',
  );
  assert.equal(
    selRestoreRebuilt4,
    selRestoreCommitted4,
    'committed and rebuilt select-restore outputs differ',
  );
  assert.equal(JSON.parse(selRestoreRebuilt4).status, 'ok');

  const selPageArgs1 = [
    'select-transcript-page',
    ptMtPath,
    '--session-id',
    ptMtId,
    '--snapshot-size',
    String(selSize),
    '--direction',
    'backward',
    '--limit',
    '25',
    '--threads',
    '1',
  ];
  const selPageArgs4 = [
    'select-transcript-page',
    ptMtPath,
    '--session-id',
    ptMtId,
    '--snapshot-size',
    String(selSize),
    '--direction',
    'backward',
    '--limit',
    '25',
    '--threads',
    '4',
  ];
  const selPageRebuilt1 = runHelper(rebuilt, selPageArgs1, {
    encoding: 'utf8',
    timeout: helperTimeout,
  });
  const selPageRebuilt4 = runHelper(rebuilt, selPageArgs4, {
    encoding: 'utf8',
    timeout: helperTimeout,
  });
  const selPageCommitted4 = runHelper(committed, selPageArgs4, {
    encoding: 'utf8',
    timeout: helperTimeout,
  });

  // Persistent worker subcommand parity: ready handshake, ping/pong,
  // scan-catalog byte-for-byte parity with one-shot, and clean shutdown.
  const workerInput =
    [
      JSON.stringify({ id: 0, op: 'ping' }),
      JSON.stringify({ id: 1, op: 'scan-catalog', args: [chats] }),
      JSON.stringify({ id: 0, op: 'shutdown' }),
    ].join('\n') + '\n';
  const parseWorkerSession = (raw) =>
    raw
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
  const wCommitted = parseWorkerSession(
    runHelper(committed, ['worker', '--threads', '2'], {
      input: workerInput,
      encoding: 'utf8',
      timeout: helperTimeout,
    }),
  );
  const wRebuilt = parseWorkerSession(
    runHelper(rebuilt, ['worker', '--threads', '2'], {
      input: workerInput,
      encoding: 'utf8',
      timeout: helperTimeout,
    }),
  );
  assert.equal(wCommitted[0]?.type, 'ready');
  assert.equal(wCommitted[0]?.version, 1);
  assert.equal(wCommitted[0]?.sourceSha256, expectedSha);
  assert.equal(wRebuilt[0]?.type, 'ready');
  assert.equal(wRebuilt[0]?.sourceSha256, expectedSha);
  assert.ok(wCommitted.some((f) => f.type === 'pong' && f.id === 0));
  assert.ok(wCommitted.some((f) => f.type === 'shutdown_ack' && f.id === 0));
  assert.ok(wRebuilt.some((f) => f.type === 'pong' && f.id === 0));
  assert.ok(wRebuilt.some((f) => f.type === 'shutdown_ack' && f.id === 0));
  const wCommittedCat = wCommitted.find((f) => f.id === 1 && f.type === 'ok');
  const wRebuiltCat = wRebuilt.find((f) => f.id === 1 && f.type === 'ok');
  const latestOneShotCommitted = runHelper(committed, ['scan-catalog', chats], {
    encoding: 'utf8',
    timeout: helperTimeout,
  });
  const latestOneShotRebuilt = runHelper(rebuilt, ['scan-catalog', chats], {
    encoding: 'utf8',
    timeout: helperTimeout,
  });
  assert.equal(
    wCommittedCat?.stdout,
    latestOneShotCommitted,
    'committed worker scan-catalog output must match one-shot byte-for-byte',
  );
  assert.equal(
    wRebuiltCat?.stdout,
    latestOneShotRebuilt,
    'rebuilt worker scan-catalog output must match one-shot byte-for-byte',
  );
  assert.equal(
    selPageRebuilt4,
    selPageRebuilt1,
    'select-transcript-page --threads 4 must match --threads 1 byte-for-byte',
  );
  assert.equal(
    selPageRebuilt4,
    selPageCommitted4,
    'committed and rebuilt select-transcript-page outputs differ',
  );
  assert.equal(JSON.parse(selPageRebuilt4).status, 'ok');
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}
