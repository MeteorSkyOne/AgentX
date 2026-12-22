#!/usr/bin/env python3
"""Local ACP peer for permission, streaming and transport lifecycle scenarios."""

import json
import os
import sys

from reply_peer import wait_for_browser


def send(**data):
    print(json.dumps({"jsonrpc": "2.0", **data}), flush=True)


sid = "test-session"
resumed = False
prompt_id = None


def update(kind, **data):
    send(method="session/update", params={"sessionId": sid, "update": {"sessionUpdate": kind, **data}})


for line in sys.stdin:
    req = json.loads(line)
    if "id" not in req:
        if req.get("method") == "session/cancel" and prompt_id is not None:
            send(id=prompt_id, result={"stopReason": "cancelled"})
            prompt_id = None
        continue
    method = req.get("method")
    if method == "initialize":
        send(id=req["id"], result={"protocolVersion": 1})
    elif method in ("session/new", "session/resume", "session/load"):
        resumed = req["params"].get("sessionId") == sid
        send(id=req["id"], result={"sessionId": sid})
    elif method == "session/prompt":
        prompt_id = req["id"]
        prompt = req["params"]["prompt"][0]["text"]
        if prompt.endswith("timeline-test"):
            for tid, text in [("a", "检查完毕"), ("b", "修复完成")]:
                update("tool_call", toolCallId=tid, name="read_file", status="in_progress")
                update("tool_call_update", toolCallId=tid, status="completed")
                if tid == "b":
                    wait_for_browser("agy")
                update("agent_message_chunk", text=text)
            send(id=prompt_id, result={"stopReason": "end_turn"})
            continue
        if prompt == "attachment-test":
            update("agent_message_chunk", text="Reading")
            wait_for_browser("image")
            update("agent_message_chunk", text=" image")
            wait_for_browser("finish")
            update("agent_message_chunk", text=" complete")
            send(id=prompt_id, result={"stopReason": "end_turn"})
            continue
        if prompt == "disconnect":
            update("agent_message_chunk", text="Response before disconnection")
            os.close(1)  # Broken transport with a live PID and stdin.
            continue
        if prompt == "resume":
            update("tool_call", toolCallId="work", name="read_file", status="in_progress")
            update("agent_message_chunk", text="Session restored" if resumed else "Lost session")
            update("tool_call_update", toolCallId="work", status="completed")
            send(id=prompt_id, result={"stopReason": "end_turn"})
            continue
        if prompt == "deploy":
            update("agent_message_chunk", text="Preparing deployment")
            update("tool_call", toolCallId="deploy", name="run_command", status="in_progress")
            continue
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
