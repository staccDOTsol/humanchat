# Interview prover stack

This is the local prover humanchat uses to score interviews.

- `prover-proxy.py` listens on `127.0.0.1:18791`.
- `GET /v1/pow-challenge` returns a challenge.
- `GET /v1/models` advertises `staccs/Qwen3.5-9B-Ablit-Qwencoin-GGUF`.
- `POST /v1/chat/completions` is forwarded to llama-server on `127.0.0.1:8088`.

Start it with `./start-prover.sh` after llama-server is up.

The public address used by the live site is `https://humanchat-prover.surebets.fun`, a Cloudflare tunnel to this proxy. `PROVER_URL` in `wrangler.jsonc` points there.
