#!/bin/sh
set -eu
task_root=$(CDPATH= cd -- "$(dirname -- "$0")/../.." && pwd)
cd "$task_root"
test -x .venv/bin/python || python3.11 -m venv .venv
.venv/bin/python -m pip install --disable-pip-version-check --no-cache-dir -r tools/dinov2-export/requirements.lock.txt
exec .venv/bin/python tools/dinov2-export/export.py
