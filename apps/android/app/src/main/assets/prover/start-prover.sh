#!/bin/sh
# Local interview prover. Serves the proof-of-work challenge and forwards scoring to llama-server.
# llama-server must already be listening on 127.0.0.1:8088.
set -eu
ROOT=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
PORT=${PROVER_PORT:-18791}
exec python3 "$ROOT/prover-proxy.py"
