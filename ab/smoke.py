"""A scripted OpenAI-compatible server for `npm run ab:dry` (no network, no money).

It plays a fixed 2-turn trajectory through the real provider code, so a dry run
exercises SSE parsing, the meter, transcript sync and the verifiers.
"""
import json
import sys
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer


def chunk(payload):
    return f"data: {json.dumps(payload)}\n\n".encode()


WAITS = 0


def turn_payload(second, body):
    base = {"id": "dry", "object": "chat.completion.chunk", "model": "dry"}
    if not second:
        call = {"index": 0, "id": "dry-1", "type": "function",
                "function": {"name": "bash", "arguments": json.dumps({"command": "echo dry-run-ok", "timeout_s": 30})}}
        return [
            {**base, "choices": [{"index": 0, "delta": {"tool_calls": [call]}, "finish_reason": None}]},
            {**base, "choices": [{"index": 0, "delta": {}, "finish_reason": "tool_calls"}],
             "usage": {"prompt_tokens": 400, "completion_tokens": 40}},
        ]
    # If the model is asked how many results it saw, answer from the transcript
    # (the same probe should work in both modes). Otherwise just finish.
    text = json.dumps(body.get("messages", []))
    if "how many" in text.lower() and '"results"' not in text:
        return [
            {**base, "choices": [{"index": 0, "delta": {"content": "I cannot see that in my context."}, "finish_reason": None}]},
            {**base, "choices": [{"index": 0, "delta": {}, "finish_reason": "stop"}],
             "usage": {"prompt_tokens": 120, "completion_tokens": 12}},
        ]
    return [
        {**base, "choices": [{"index": 0, "delta": {"content": "Dry run finished."}, "finish_reason": None}]},
        {**base, "choices": [{"index": 0, "delta": {}, "finish_reason": "stop"}],
         "usage": {"prompt_tokens": 90, "completion_tokens": 20}},
    ]


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def do_POST(self):
        length = int(self.headers.get("content-length") or 0)
        body = json.loads(self.rfile.read(length) or b"{}")
        second = any(m.get("role") == "tool" for m in body.get("messages", []))
        self.send_response(200)
        self.send_header("content-type", "text/event-stream")
        self.end_headers()
        for payload in turn_payload(second, body):
            self.wfile.write(chunk(payload))
        self.wfile.write(b"data: [DONE]\n\n")
        self.wfile.flush()


if __name__ == "__main__":
    port = int(sys.argv[1]) if len(sys.argv) > 1 else 0
    server = ThreadingHTTPServer(("127.0.0.1", port), Handler)
    print(server.server_address[1], flush=True)
    server.serve_forever()
