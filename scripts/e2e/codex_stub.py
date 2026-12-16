#!/usr/bin/env python3
"""Minimal local app-server protocol. Hold the turn until the browser steers it."""

import json
import sys


def send(**payload):
    print(json.dumps({"jsonrpc": "2.0", **payload}), flush=True)


thread = "e2e-thread"
seq = 0
for line in sys.stdin:
    req = json.loads(line)
    if "id" not in req:
        continue
    rid = req["id"]
    method = req["method"]
    if method == "initialize":
        send(id=rid, result={"userAgent": "agentx-e2e"})
    elif method in ("thread/start", "thread/resume"):
        send(id=rid, result={"thread": {"id": thread}, "model": "local"})
    elif method == "turn/start":
        seq += 1
        turn = {"id": f"turn-{seq}"}
        send(id=rid, result={"turn": turn})
        send(method="turn/started", params={"threadId": thread, "turn": turn})
        partial = "partial answer" if "fail once" in str(req) and seq == 1 else "streaming answer"
        handoff = seq == 1 and "plan the release" in str(req)
        if handoff:
            partial = "@bot2 check the plan"
        event = {"threadId": thread, "turnId": turn["id"], "itemId": "assistant"}
        send(method="item/agentMessage/delta", params={**event, "delta": partial})
        if partial == "partial answer":
            send(
                method="turn/completed",
                params={
                    "threadId": thread,
                    "turn": {**turn, "status": "failed", "error": {"message": "deliberate provider error"}},
                },
            )
        elif handoff or seq > 1:
            send(method="turn/completed", params={"threadId": thread, "turn": {**turn, "status": "completed"}})
    elif method == "turn/steer":
        text = "".join(part.get("text", "") for part in req["params"]["input"])
        send(id=rid, result={"accepted": True, "turnId": turn["id"]})
        send(method="item/agentMessage/delta", params={**event, "delta": " received " + text})
        send(method="turn/completed", params={"threadId": thread, "turn": {**turn, "status": "completed"}})
    else:
        send(id=rid, result={})
