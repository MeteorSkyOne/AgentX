#!/usr/bin/env python3
"""Minimal local app-server protocol. Hold the turn until the browser steers it."""

import json
import os
import sys

from reply_peer import wait_for_browser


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
        params = req["params"]
        prompt = params["input"][0]["text"]
        if prompt.endswith("break transport"):
            print("unrelated startup warning", file=sys.stderr, flush=True)
            send(method="item/agentMessage/delta", params={**event, "delta": "Before EOF"})
            os.close(1)  # Keep stdin and process alive until the runtime retires this peer.
            continue
        if prompt.endswith("recover transport"):
            send(method="item/agentMessage/delta", params={**event, "delta": "**Reconnected**"})
            send(method="turn/completed", params={"threadId": thread, "turn": {**turn, "status": "completed"}})
            continue
        if prompt.endswith("timeline-test") or prompt.endswith("timeline-goal"):
            def item(method, **data):
                send(method=method, params={"threadId": thread, "turnId": turn["id"], **data})

            def tool(tid):
                call = {"type": "commandExecution", "id": tid, "name": "read"}
                item("item/started", item=call)
                item("item/completed", item=call)

            if prompt.endswith("timeline-goal"):
                item("item/agentMessage/delta", itemId="reuse", delta="Goal update")
                send(method="turn/completed", params={"threadId": thread, "turn": {**turn, "status": "completed"}})
                turn = {"id": "next"}
                send(method="turn/started", params={"threadId": thread, "turn": turn})
                tool("t3")
                item("item/agentMessage/delta", itemId="reuse", delta="Goal complete")
                item("thread/goal/updated", goal={"objective": "timeline-goal", "status": "complete"})
            else:
                tool("t1")
                item("item/agentMessage/delta", itemId="progress", delta="检查")
                item("item/agentMessage/delta", itemId="progress", delta="完毕")
                item("item/completed", item={"type": "agentMessage", "id": "progress",
                                             "text": "检查完毕", "phase": "commentary"})
                tool("t2")
                wait_for_browser("codex")
                item("item/agentMessage/delta", itemId="tmp", delta="This must disappear")
                item("error", willRetry=True)
                item("item/completed", item={"type": "agentMessage", "id": "done",
                                             "text": "修复完成", "phase": "final_answer"})
            send(method="turn/completed", params={"threadId": thread, "turn": {**turn, "status": "completed"}})
            continue
        dinner = prompt.endswith("讨论下今晚吃什么")
        if dinner:
            instructions = params["collaborationMode"]["settings"]["developer_instructions"] or ""
            assert "Name: luna" in instructions
            assert "You are @luna." in prompt and "Other recipients: @dsf_pi." in prompt
            assert prompt.endswith("Current user message:\n讨论下今晚吃什么")
            send(method="item/agentMessage/delta", params={**event, "delta": "@lu"})
            partial = "na @dsf_pi 今晚吃火锅"
        send(method="item/agentMessage/delta", params={**event, "delta": partial})
        if partial == "partial answer":
            send(
                method="turn/completed",
                params={
                    "threadId": thread,
                    "turn": {**turn, "status": "failed", "error": {"message": "deliberate provider error"}},
                },
            )
        elif dinner or handoff or (seq > 1 and not prompt.endswith("hold group turn")):
            send(method="turn/completed", params={"threadId": thread, "turn": {**turn, "status": "completed"}})
    elif method == "turn/steer":
        text = "".join(part.get("text", "") for part in req["params"]["input"])
        if text.endswith("改吃烧烤"):
            assert "You are @luna." in text and text.endswith("Current user message:\n改吃烧烤")
            text = "改吃烧烤"
        send(id=rid, result={"accepted": True, "turnId": turn["id"]})
        send(method="item/agentMessage/delta", params={**event, "delta": " received " + text})
        send(method="turn/completed", params={"threadId": thread, "turn": {**turn, "status": "completed"}})
    else:
        send(id=rid, result={})
