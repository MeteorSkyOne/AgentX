#!/usr/bin/env python3
"""Local ACP peer. Echo the actual permission choice returned by AgentX."""

import json
import sys


def send(**data):
    print(json.dumps({"jsonrpc": "2.0", **data}), flush=True)


sid = "test-session"
for line in sys.stdin:
    req = json.loads(line)
    if "id" not in req:
        continue
    method = req.get("method")
    if method == "initialize":
        send(id=req["id"], result={"protocolVersion": 1})
    elif method in ("session/new", "session/resume", "session/load"):
        send(id=req["id"], result={"sessionId": sid})
    elif method == "session/prompt":
        prompt_id = req["id"]
        send(
            id="permission",
            method="session/request_permission",
            params={
                "sessionId": sid,
                "toolCall": {"toolCallId": "read", "name": "read_file", "title": "Read docs"},
                "options": [
                    {"optionId": "accept", "name": "Allow", "kind": "allow_once"},
                    {"optionId": "deny", "name": "Deny", "kind": "reject_once"},
                ],
            },
        )
    elif req["id"] == "permission":
        choice = req["result"]["outcome"]["optionId"]
        send(
            method="session/update",
            params={
                "sessionId": sid,
                "update": {
                    "sessionUpdate": "agent_message_chunk",
                    "content": {"type": "text", "text": "Decision: " + choice},
                },
            },
        )
        send(id=prompt_id, result={"stopReason": "end_turn"})
    else:
        send(id=req["id"], result={})
