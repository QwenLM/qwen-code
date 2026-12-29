import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { arch, tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const rust = process.argv.includes('--rust');
const answer = process.argv.includes('--answer')
  ? '卡片是红色的。\n<sample>'
  : undefined;
const work = await mkdtemp(join(tmpdir(), 'qwen-skydive-picture-worker-'));
const qwenHome = join(work, 'qwen');
const calls = [];
const proposal = answer
  ? { kind: 'answer', answer }
  : {
      kind: 'ink',
      surface: 'canvas',
      arrow: { from: [0.2, 0.3], to: [0.5, 0.6] },
      box: { from: [0.3, 0.4], to: [0.8, 0.9] },
      stroke: [
        { x: 0.1, y: 0.2, pressure: 0.2, t: 0 },
        { x: 0.6, y: 0.6, pressure: 0.8, t: 70 },
      ],
    };
const provider = createServer(async (request, response) => {
  const chunks = [];
  for await (const chunk of request) chunks.push(chunk);
  calls.push({
    path: request.url,
    auth: request.headers.authorization,
    body: JSON.parse(Buffer.concat(chunks).toString()),
  });
  response.setHeader('content-type', 'application/json');
  response.end(
    JSON.stringify({
      choices: [
        {
          finish_reason: 'stop',
          message: { content: JSON.stringify(proposal) },
        },
      ],
    }),
  );
});
provider.listen(0, '127.0.0.1');
await once(provider, 'listening');
try {
  const baseUrl = `http://127.0.0.1:${provider.address().port}/v1`;
  await mkdir(qwenHome);
  await writeFile(
    join(qwenHome, 'settings.json'),
    JSON.stringify({
      modelProviders: {
        openai: [
          {
            id: 'native-test-vision',
            baseUrl,
            envKey: 'SKYDIVE_NATIVE_TEST_KEY',
            capabilities: { vision: true },
          },
        ],
      },
    }),
  );
  await writeFile(
    join(qwenHome, '.env'),
    'SKYDIVE_NATIVE_TEST_KEY=native-fixture-token\n',
  );
  const harness = join(work, 'PlannerHarness.swift');
  const executable = join(work, 'planner-harness');
  if (!rust) {
    await writeFile(
      harness,
      `
import CoreGraphics
import Foundation

@main enum PlannerHarness {
    static func main() async throws {
        let planner = try PicturePlanner()
        defer { planner.cancel() }
        let routes = try await planner.routes()
        precondition(routes.count == 1 && routes[0].model == "native-test-vision")
        let context = CGContext(data: nil, width: 64, height: 48, bitsPerComponent: 8,
                                bytesPerRow: 0, space: CGColorSpaceCreateDeviceRGB(),
                                bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue)!
        context.setFillColor(red: 1, green: 0, blue: 0, alpha: 1)
        context.fill(CGRect(x: 0, y: 0, width: 64, height: 48))
        let jpeg = PicturePlanner.jpeg(context.makeImage()!)!
        if let expected = ProcessInfo.processInfo.environment["QWEN_SKYDIVE_FIXTURE_ANSWER"] {
            let result = try await planner.inspect(jpeg, route: routes[0], question: "What is on the test card?", allowInk: false)
            precondition(result.kind == "answer" && result.answerText == expected)
            return
        }
        let result = try await planner.inspect(jpeg, route: routes[0], question: "Point to the red test card", allowInk: true)
        precondition(result.kind == "ink" && result.arrow?.to == [0.5, 0.6])
        precondition(result.surface == .canvas && result.box?.from == [0.3, 0.4])
        let display = CGRect(x: -80, y: 10, width: 80, height: 64)
        let geometry = PictureGeometry(display: display, workArea: display, window: display)!
        let anchor = InkAnchor(window: 12, pid: 34, processStartedAt: Date(timeIntervalSince1970: 1))
        let marker = result.annotation(anchor: anchor) { geometry.windowPoint($0, width: 64, height: 48) }!
        precondition(marker.anchor == anchor && marker.drawing.box!.minY < marker.drawing.box!.maxY)
        precondition(marker.drawing.stroke?.map { $0.pressure } == [0.2, 0.8])
        var document = InkDocument()
        precondition(document.commit(marker, on: result.surface!))
        precondition(document.entries[.canvas(anchor)] != nil)
        let untrusted = PictureProposal(kind: "ink", answer: nil, surface: nil, arrow: nil,
            text: .init(at: [0.4, 0.4], value: String(UnicodeScalar(0x202e)!) + "misleading label"),
            box: nil, stroke: nil)
        precondition(untrusted.annotation(anchor: anchor) { $0 } == nil)
    }
}
`,
    );
    const build = spawnSync(
      'xcrun',
      [
        'swiftc',
        '-target',
        `${arch() === 'arm64' ? 'arm64' : 'x86_64'}-apple-macosx14.0`,
        '-o',
        executable,
        fileURLToPath(new URL('WorkerPipe.swift', import.meta.url)),
        fileURLToPath(new URL('InkGeometry.swift', import.meta.url)),
        fileURLToPath(new URL('PictureGeometry.swift', import.meta.url)),
        fileURLToPath(new URL('PicturePlanner.swift', import.meta.url)),
        harness,
      ],
      { encoding: 'utf8' },
    );
    assert.equal(build.status, 0, build.stderr);
  }
  const args = rust
    ? [
        'test',
        '--locked',
        '--manifest-path',
        fileURLToPath(new URL('../windows/Cargo.toml', import.meta.url)),
        '--bin',
        'qwen-skydive-preview',
        'picture_round_trip_with_packaged_worker',
        '--',
        '--ignored',
      ]
    : [];
  const child = spawn(rust ? 'cargo' : executable, args, {
    env: {
      ...(rust ? process.env : {}),
      ...(answer ? { QWEN_SKYDIVE_FIXTURE_ANSWER: answer } : {}),
      QWEN_HOME: qwenHome,
      QWEN_SKYDIVE_WORKER_NODE: process.execPath,
      QWEN_SKYDIVE_WORKER_ENTRY: fileURLToPath(
        new URL('../../../../dist/cli.js', import.meta.url),
      ),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let errorOutput = '';
  child.stderr.on('data', (data) => {
    errorOutput += data;
  });
  child.stdout.on('data', (data) => {
    errorOutput += data;
  });
  const timeout = setTimeout(
    () => child.kill('SIGKILL'),
    rust ? 60_000 : 15_000,
  );
  const [status, signal] = await once(child, 'exit');
  clearTimeout(timeout);
  assert.equal(status, 0, errorOutput || signal);
  assert.equal(calls.length, 1);
  const [call] = calls;
  assert.equal(call.path, '/v1/chat/completions');
  assert.equal(call.auth, 'Bearer native-fixture-token');
  assert.equal(call.body.model, 'native-test-vision');
  assert(!('tools' in call.body));
  const parts = call.body.messages[1].content;
  const jpeg = Buffer.from(parts[0].image_url.url.split(',')[1], 'base64');
  assert.equal(jpeg.readUIntBE(0, 3), 0xffd8ff);
  assert.equal(jpeg.readUInt16BE(jpeg.length - 2), 0xffd9);
  assert.equal(
    parts[1].text,
    answer ? 'What is on the test card?' : 'Point to the red test card',
  );
  console.log(
    `${rust ? 'Rust' : 'Swift'} synthetic JPEG, private worker transport, and decoded ${answer ? 'plain-text answer' : 'Ink'} verified.`,
  );
} finally {
  await new Promise((resolve) => provider.close(resolve));
  await rm(work, { recursive: true, force: true });
}
