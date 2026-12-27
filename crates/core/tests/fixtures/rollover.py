"""Chief context rollover fixture. argv: scenario (codex|claude), state dir.
state/tokens: context tokens the next turn reports. state/calls.log: one line per session start/resume and turn."""
import json, pathlib, sys
scenario, state = sys.argv[1], pathlib.Path(sys.argv[2])
state.mkdir(parents=True, exist_ok=True)
def out(v): print(json.dumps(v), flush=True)
def log(line):
    with open(state / "calls.log", "a") as f: f.write(line + "\n")
def bump(name):
    path = state / name
    n = int(path.read_text()) + 1 if path.exists() else 1
    path.write_text(str(n))
    return n
def tokens():
    path = state / "tokens"
    return int(path.read_text()) if path.exists() else 200

for line in sys.stdin:
    v = json.loads(line)
    method = v.get("method")
    if scenario == "claude":
        if v.get("request_id") == "init":
            session = "claude-%d" % bump("sessions")
            out({"type": "control_response", "response": {"request_id": "init", "subtype": "success"}})
            out({"type": "system", "subtype": "init", "session_id": session})
        elif v.get("type") == "user":
            n = bump("turns")
            log("turn %d" % n)
            t = tokens()
            out({"type": "assistant", "session_id": session, "message": {"id": "m%d" % n, "content": [
                {"type": "text", "text": "Reply %d" % n}],
                "usage": {"input_tokens": t, "cache_read_input_tokens": 0, "cache_creation_input_tokens": 0, "output_tokens": 0}}})
            out({"type": "result", "subtype": "success", "session_id": session, "is_error": False, "result": "Reply %d" % n})
        else:
            raise AssertionError(v)
    elif method == "initialize": out({"id": 1, "result": {}})
    elif method == "initialized": pass
    elif method == "thread/start":
        thread = "fresh-%d" % bump("sessions")
        log("start " + thread)
        out({"id": 2, "result": {"thread": {"id": thread}}})
    elif method == "thread/resume":
        thread = v["params"]["threadId"]
        log("resume " + thread)
        out({"id": 2, "result": {"thread": {"id": thread}}})
    elif method == "turn/start":
        n = bump("turns")
        log("turn %d" % n)
        params = {"threadId": v["params"]["threadId"], "turnId": "turn-%d" % n}
        out({"method": "turn/started", "params": {**params, "turn": {"id": params["turnId"]}}})
        out({"id": 3, "result": {"turn": {"id": params["turnId"]}}})
        out({"method": "thread/tokenUsage/updated", "params": {**params, "tokenUsage": {
            "last": {"totalTokens": tokens()}, "modelContextWindow": 258400}}})
        out({"method": "item/agentMessage/delta", "params": {**params, "itemId": "reply-%d" % n, "delta": "Reply %d" % n}})
        out({"method": "turn/completed", "params": {**params, "turn": {"id": params["turnId"], "status": "completed"}}})
    else:
        raise AssertionError("Unexpected request: " + line)
