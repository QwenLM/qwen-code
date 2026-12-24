#!/usr/bin/env bash
set -eu

python3 -B -m pytest -p no:cacheprovider "$TEST_DIR/test_outputs.py" -rA
