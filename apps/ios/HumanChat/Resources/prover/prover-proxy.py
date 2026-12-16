#!/usr/bin/env python3
"""Local prover front for humanchat. Answers the free proof-of-work challenge and forwards chat to llama-server."""
import json
import secrets
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

UP = "http://127.0.0.1:8088"
ADVERTISE = "staccs/Qwen3.5-9B-Ablit-Qwencoin-GGUF"
LOCAL = "staccs-qwen35-9b-ablit-qwencoin"

class H(BaseHTTPRequestHandler):
    def log_message(self, fmt, *args):
        return

    def _send(self, code, obj):
        raw = json.dumps(obj).encode()
        self.send_response(code)
        self.send_header("content-type", "application/json")
        self.send_header("content-length", str(len(raw)))
        self.end_headers()
        self.wfile.write(raw)

    def do_GET(self):
        path = self.path.split("?", 1)[0]
        if path == "/v1/pow-challenge":
            self._send(200, {"challenge": secrets.token_hex(16), "bits": 8, "expires_at": 0})
            return
        if path in ("/v1/models", "/health"):
            self._send(200, {"object": "list", "data": [{"id": ADVERTISE, "recommended": True, "live_workers": 1}]})
            return
        self._send(404, {"error": "not_found"})

    def do_POST(self):
        path = self.path.split("?", 1)[0]
        if path != "/v1/chat/completions":
            self._send(404, {"error": "not_found"})
            return
        n = int(self.headers.get("content-length") or 0)
        raw = self.rfile.read(n) if n else b"{}"
        try:
            body = json.loads(raw.decode() or "{}")
        except ValueError:
            self._send(400, {"error": "bad_json"})
            return
        body["model"] = LOCAL
        data = json.dumps(body).encode()
        req = urllib.request.Request(UP + "/v1/chat/completions", data=data, headers={"content-type": "application/json"})
        try:
            with urllib.request.urlopen(req, timeout=120) as resp:
                out = resp.read()
                self.send_response(resp.status)
                self.send_header("content-type", "application/json")
                self.send_header("content-length", str(len(out)))
                self.end_headers()
                self.wfile.write(out)
        except Exception as e:
            self._send(502, {"error": type(e).__name__})

if __name__ == "__main__":
    ThreadingHTTPServer(("127.0.0.1", 18791), H).serve_forever()
