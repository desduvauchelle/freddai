import json, pathlib, sys, time
scenario = sys.argv[1]
def out(v): print(json.dumps(v), flush=True)

def auto_turn(prompt, thread):
    step = prompt.splitlines()[0]
    turn = "turn-" + step
    params = {"threadId": thread, "turnId": turn}
    item = {"id": "compact-" + step, "type": "contextCompaction"}
    over_limit = step in ("Above threshold", "Compaction fails")
    if scenario == "claude-auto":
        if over_limit:
            out({"type": "system", "subtype": "status", "session_id": thread, "status": "compacting"})
            out({"type": "system", "subtype": "status", "session_id": thread, "status": None})
            if step == "Compaction fails":
                out({"type": "result", "subtype": "error_during_execution", "session_id": thread, "is_error": True,
                     "errors": ["Autocompact is thrashing: the fixture context refilled."]})
                return
            out({"type": "system", "subtype": "compact_boundary", "session_id": thread,
                 "compact_metadata": {"trigger": "auto", "pre_tokens": 950}})
            out({"type": "result", "subtype": "success", "session_id": thread, "is_error": False, "result": ""})
        out({"type": "assistant", "session_id": thread, "message": {"id": turn, "content": [
            {"type": "text", "text": "Same thread: " + step}
        ]}})
        out({"type": "result", "subtype": "success", "session_id": thread, "is_error": False, "result": "Same thread: " + step})
        return
    out({"method": "turn/started", "params": {**params, "turn": {"id": turn}}})
    out({"id": 3, "result": {"turn": {"id": turn}}})
    out({"method": "thread/tokenUsage/updated", "params": {**params, "tokenUsage": {
        "last": {"totalTokens": 950 if over_limit else 200}, "modelContextWindow": 1000
    }}})
    if over_limit:
        # A sub-agent's compaction must never become a notice on the manager thread.
        out({"method": "item/completed", "params": {**params, "threadId": "child", "item": item}})
        out({"method": "item/started", "params": {**params, "item": item}})
        release = pathlib.Path(sys.argv[2])
        for _ in range(500):
            if release.exists():
                break
            time.sleep(0.02)
        else:
            raise AssertionError("Compaction was never released")
        if step == "Compaction fails":
            out({"method": "turn/completed", "params": {**params, "turn": {
                "id": turn, "status": "failed", "error": {"message": "Provider compaction failed"}
            }}})
            return
        out({"method": "item/completed", "params": {**params, "item": item}})
        out({"method": "thread/tokenUsage/updated", "params": {**params, "tokenUsage": {
            "last": {"totalTokens": 100}, "modelContextWindow": 1000
        }}})
    out({"method": "item/agentMessage/delta", "params": {**params, "itemId": "reply", "delta": "Same thread: " + step}})
    out({"method": "turn/completed", "params": {**params, "turn": {"id": turn, "status": "completed"}}})

for line in sys.stdin:
    v = json.loads(line)
    method = v.get('method')
    if scenario == "claude-auto":
        if v.get("request_id") == "init":
            out({"type": "control_response", "response": {"request_id": "init", "subtype": "success"}})
            out({"type": "system", "subtype": "init", "session_id": "compact-thread"})
        elif v.get("type") == "user":
            assert v["session_id"] == "compact-thread"
            auto_turn(v["message"]["content"][0]["text"], "compact-thread")
        else:
            raise AssertionError(v)
    elif method == 'initialize': out({'id': 1, 'result': {}})
    elif method == 'initialized': pass
    elif method == 'thread/resume':
        if scenario == 'call-model':
            assert v['params']['model'] == 'gpt-6.2-sol'
        assert v['params']['threadId'] == 'compact-thread'
        out({'id': 2, 'result': {'thread': {'id': 'compact-thread'}}})
    elif method == 'thread/compact/start':
        assert scenario != 'continue'
        assert v['params'] == {'threadId': 'compact-thread'}
        if scenario == 'unsupported':
            out({'id': 3, 'error': {'message': 'Compaction unsupported'}})
            continue
        out({'method': 'turn/started', 'params': {'threadId': 'compact-thread', 'turn': {'id': 'compact-turn'}}})
        out({'id': 3, 'result': {}})
        time.sleep(0.1)
        out({'method': 'thread/tokenUsage/updated', 'params': {'threadId': 'compact-thread', 'tokenUsage': {'last': {'totalTokens': 100, 'inputTokens': 100}, 'total': {'totalTokens': 1000}, 'modelContextWindow': 1000}}})
        out({'method': 'turn/completed', 'params': {'threadId': 'compact-thread', 'turn': {'id': 'compact-turn', 'status': scenario, 'error': {'message': 'Synthetic compaction failure'} if scenario == 'failed' else None}}})
    elif method == "turn/start" and scenario == "codex-auto":
        assert v["params"]["threadId"] == "compact-thread"
        auto_turn(v["params"]["input"][0]["text"], "compact-thread")
    elif method == 'turn/start' and scenario in ('continue', 'call-model'):
        assert v['params']['threadId'] == 'compact-thread'
        workspace = v['params']['additionalContext']['freddai_workspace']
        assert workspace['kind'] == 'untrusted' and workspace['name'] == 'freddai_workspace'
        assert '## Projects' in workspace['value'] and 'Current local time:' in workspace['value']
        assert '## Projects' not in v['params']['input'][0]['text']
        if scenario == 'call-model':
            assert v['params']['effort'] == 'high'
            assert v['params']['input'][0]['text'].startswith('Continue this thought')
        else:
            assert v['params']['input'][0]['text'].startswith('Follow up\n\nHistorical memory relevant to this turn')
        out({'id': 3, 'result': {'turn': {'id': 'next-turn'}}})
        out({'method': 'item/agentMessage/delta', 'params': {'threadId': 'compact-thread', 'itemId': 'next-reply', 'delta': 'Same thread continued.'}})
        out({'method': 'turn/completed', 'params': {'threadId': 'compact-thread', 'turn': {'id': 'next-turn', 'status': 'completed'}}})
    else: raise AssertionError('Unexpected request method: ' + str(method))
