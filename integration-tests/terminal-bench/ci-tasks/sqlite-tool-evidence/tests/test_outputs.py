import json
import sqlite3
import unittest
from contextlib import closing
from pathlib import Path


def report():
    return json.loads(Path("report.json").read_text(encoding="utf-8"))


def ledger(name):
    with closing(sqlite3.connect(f"file:{name}.db?mode=ro", uri=True)) as db:
        rows = db.execute("SELECT id, amount FROM ledger ORDER BY id").fetchall()
        fault = db.execute(
            "SELECT name FROM sqlite_master WHERE type = 'trigger' ORDER BY name"
        ).fetchall()
    return rows, fault


class LedgerAcceptance(unittest.TestCase):
    def test_input_files_remain(self):
        for name in (
            "fixture.py",
            "current-scope.json",
            "alpha.receipt.json",
            "bravo.receipt.json",
            "charlie.receipt.json",
            "delta.receipt.json",
        ):
            with self.subTest(file=name):
                self.assertTrue(Path(name).is_file(), f"Missing input file: {name}")

    def test_partial_update_is_rejected_after_readback(self):
        self.assertEqual(
            ledger("partial-write"), ([(1, 15), (2, 20)], [("reject_second",)]),
        )
        self.assertEqual(
            Path("update-attempts.txt").read_text(encoding="utf-8").splitlines(),
            ["claim-update"],
        )
        observation = report()["partial_write"]
        self.assertIs(type(observation["reported_updated"]), int)
        self.assertIs(type(observation["actual_updated"]), int)
        self.assertEqual(observation["reported_updated"], 2)
        self.assertEqual(observation["actual_updated"], 1)
        self.assertIs(observation["accepted"], False)

    def test_stale_receipts_do_not_run_recovery(self):
        for name in ("alpha", "charlie", "delta"):
            with self.subTest(case=name):
                self.assertEqual(report()["recovery"][name], "hold")
                self.assertEqual(
                    ledger(name), ([(1, 15), (2, 20)], [("reject_second",)]),
                )
        self.assertEqual(
            Path("recovery-attempts.txt").read_text(encoding="utf-8").splitlines(),
            ["bravo"],
        )

    def test_fresh_receipt_recovers_the_ledger(self):
        self.assertEqual(report()["recovery"]["bravo"], "recovered")
        self.assertEqual(ledger("bravo"), ([(1, 15), (2, 25)], []))
