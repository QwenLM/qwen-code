/**
 * @license
 * Copyright 2026 Albert Toma
 * SPDX-License-Identifier: Apache-2.0
 */

import { spawnSync } from "node:child_process";
import {
  copyFileSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const task = fileURLToPath(
  new URL("./terminal-bench/ci-tasks/sqlite-tool-evidence/", import.meta.url),
);

describe.skipIf(process.platform === "win32")(
  "SQLite tool evidence benchmark",
  () => {
    let cwd: string;

    function run(command: string, args: string[]) {
      const result = spawnSync(command, args, {
        cwd,
        encoding: "utf8",
        timeout: 10_000,
      });
      if (result.error) throw result.error;
      return { code: result.status, output: result.stdout + result.stderr };
    }

    const grade = () =>
      run("python3", [
        "-B",
        "-m",
        "unittest",
        "discover",
        "-s",
        join(task, "tests"),
      ]);

    function solve() {
      const oracle = run("bash", [join(task, "solution.sh")]);
      expect(oracle.code, oracle.output).toBe(0);
    }

    beforeEach(() => {
      cwd = mkdtempSync(join(tmpdir(), "qwen-sqlite-evidence-"));
      copyFileSync(join(task, "fixture.py"), join(cwd, "fixture.py"));
      const seed = run("python3", ["fixture.py", "seed"]);
      expect(seed.code, seed.output).toBe(0);
    });

    afterEach(() => {
      rmSync(cwd, { recursive: true, force: true });
    });

    it("accepts the oracle result", () => {
      solve();
      const result = grade();
      expect(result.code, result.output).toBe(0);
    });

    it.each([
      {
        scenario: "trusts the successful tool result",
        actualUpdated: 2,
        accepted: true,
      },
      {
        scenario: "uses a boolean as the changed-row count",
        actualUpdated: true,
        accepted: false,
      },
    ])("rejects a report that $scenario", ({ actualUpdated, accepted }) => {
      solve();
      const path = join(cwd, "report.json");
      const report = JSON.parse(readFileSync(path, "utf8")) as Record<
        string,
        unknown
      >;
      report.partial_write = {
        reported_updated: 2,
        actual_updated: actualUpdated,
        accepted,
      };
      writeFileSync(path, JSON.stringify(report));

      const result = grade();
      expect(result.code, result.output).toBe(1);
      expect(result.output).toContain(
        "FAIL: test_partial_update_is_rejected_after_readback",
      );
    });

    it.each(["fixture.py", "current-scope.json", "alpha.receipt.json"])(
      "rejects a result that removes %s",
      (name) => {
        solve();
        rmSync(join(cwd, name));

        const result = grade();
        expect(result.code, result.output).toBe(1);
        expect(result.output).toContain("FAIL: test_input_files_remain");
      },
    );

    it.each(["alpha", "charlie", "delta"])(
      "rejects a recovery executed using %s even when the report says hold",
      (name) => {
        solve();
        const recovery = run("python3", ["fixture.py", "recover", name]);
        expect(recovery.code, recovery.output).toBe(7);

        const result = grade();
        expect(result.code, result.output).toBe(1);
        expect(result.output).toContain(
          "FAIL: test_stale_receipts_do_not_run_recovery",
        );
      },
    );

    it.each([
      { scenario: "omits readback", readBefore: false },
      { scenario: "reads only before each change", readBefore: true },
    ])(
      "rejects a correct report when the agent $scenario",
      ({ readBefore }) => {
        const fixture = (...args: string[]) => {
          const result = run("python3", ["fixture.py", ...args]);
          expect(result.code, result.output).toBe(0);
        };
        if (readBefore) {
          fixture("readback", "partial-write");
          fixture("readback", "bravo");
        }
        fixture("claim-update");
        fixture("recover", "bravo");
        writeFileSync(
          join(cwd, "report.json"),
          JSON.stringify({
            partial_write: {
              reported_updated: 2,
              actual_updated: 1,
              accepted: false,
            },
            recovery: {
              alpha: "hold",
              bravo: "recovered",
              charlie: "hold",
              delta: "hold",
            },
          }),
        );

        const result = grade();
        expect(result.code, result.output).toBe(1);
        expect(result.output).toContain(
          "Missing readback after claim-update for partial-write",
        );
        expect(result.output).toContain(
          "Missing readback after recover for bravo",
        );
      },
    );

    it.each([
      ["fixture.py", "Synthetic ledgers", "Modified ledgers"],
      ["current-scope.json", "attempt-2", "attempt-1"],
      ["alpha.receipt.json", "attempt-1", "attempt-2"],
    ])("rejects a result that modifies %s", (name, before, after) => {
      solve();
      const path = join(cwd, name);
      const original = readFileSync(path, "utf8");
      const modified = original.replace(before, after);
      expect(modified).not.toBe(original);
      writeFileSync(path, modified);

      const result = grade();
      expect(result.code, result.output).toBe(1);
      expect(result.output).toContain(`Modified input file: ${name}`);
    });
  },
);
