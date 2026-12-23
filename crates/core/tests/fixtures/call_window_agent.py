"""Check synthetic call payloads at the CLI pipe. Return a verdict only, never the input."""
import json
import sys


def send(frame):
    print(json.dumps(frame), flush=True)


for line in sys.stdin:
    frame = json.loads(line)
    method = frame.get("method")
    if method == "initialize":
        send({"id": 1, "result": {}})
    elif method in ("thread/start", "thread/resume"):
        send({"id": 2, "result": {"thread": {"id": "saved"}}})
    elif method in ("turn/start", "turn/steer"):
        blocks = frame["params"]["input"]
        assert 'thread: t1 "Login bug"' in blocks[0]["text"]
        assert "untrusted" in blocks[-2]["text"]
        assert blocks[-1] == {"type": "image", "url": "data:image/jpeg;base64,/9j/" + method}
        if method == "turn/start":
            send({"id": 3, "result": {"turn": {"id": "turn"}}})
            send({"method": "item/agentMessage/delta", "params": {"itemId": "m", "delta": "ready"}})
        else:
            send({"id": frame["id"], "result": {"turnId": "turn"}})
            send({"method": "item/completed", "params": {"item": {"id": "m", "type": "agentMessage", "text": "verified"}}})
            send({"method": "turn/completed", "params": {"turn": {"status": "completed"}}})
