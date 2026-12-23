#!/usr/bin/env python3
"""Tiny read-only stdio MCP server exposing one folder (FOLDER_ROOT). Stands in for Master Chief's tools in the replay,
because the real AGENTS.md disables shell/file tools. It is NOT a Freddai tool."""
import json, os, sys
ROOT = os.path.realpath(os.environ["FOLDER_ROOT"])
def safe(name):
    p = os.path.realpath(os.path.join(ROOT, name))
    if os.path.dirname(p) != ROOT: raise ValueError("outside folder")
    return p
def list_files(a): return json.dumps(sorted(f for f in os.listdir(ROOT) if os.path.isfile(os.path.join(ROOT, f))))
def file_stat(a): return json.dumps([{"name": f, "bytes": os.path.getsize(os.path.join(ROOT, f))} for f in sorted(os.listdir(ROOT)) if os.path.isfile(os.path.join(ROOT, f))])
def read_file(a): return open(safe(a["name"]), errors="replace").read()[:4000]
TOOLS = {"folder_list_files": (list_files, "List the file names in the folder.", {}),
         "folder_file_sizes": (file_stat, "List every file in the folder with its size in bytes.", {}),
         "folder_read_file": (read_file, "Read the first 4000 characters of one file.", {"name": {"type": "string"}})}
def reply(i, result=None, error=None):
    m = {"jsonrpc": "2.0", "id": i}; m.update({"error": error} if error else {"result": result})
    sys.stdout.write(json.dumps(m) + "\n"); sys.stdout.flush()
for line in sys.stdin:
    try: m = json.loads(line)
    except Exception: continue
    meth, i = m.get("method"), m.get("id")
    if i is None: continue
    if meth == "initialize":
        reply(i, {"protocolVersion": m["params"].get("protocolVersion", "2025-06-18"), "capabilities": {"tools": {}}, "serverInfo": {"name": "folder", "version": "0"}})
    elif meth == "tools/list":
        reply(i, {"tools": [{"name": n, "description": d, "inputSchema": {"type": "object", "properties": p, "required": list(p)}, "annotations": {"readOnlyHint": True, "destructiveHint": False, "openWorldHint": False}} for n, (_, d, p) in TOOLS.items()]})
    elif meth == "tools/call":
        n = m["params"]["name"]
        try: reply(i, {"content": [{"type": "text", "text": TOOLS[n][0](m["params"].get("arguments") or {})}]})
        except Exception as e: reply(i, {"content": [{"type": "text", "text": f"error: {e}"}], "isError": True})
    else: reply(i, error={"code": -32601, "message": "unsupported"})
