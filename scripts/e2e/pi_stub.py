#!/usr/bin/env python3
"""Local Pi RPC peer that requires an extension UI selection before replying."""

import json
import sys

from reply_peer import wait_for_browser


def send(**data):
    print(json.dumps(data), flush=True)


state = {"sessionId": "test-session", "model": {"provider": "local", "id": "test", "name": "Test"}}
for line in sys.stdin:
    req = json.loads(line)
    cmd = req["type"]
    if cmd == "extension_ui_response":
        assert req["id"] == "pick"
        text = "Pi selection: " + req["value"]
        send(type="message_start", message={"role": "assistant"})
        send(type="message_update", assistantMessageEvent={"type": "text_delta", "delta": text})
        send(
            type="message_end",
            message={
                "role": "assistant",
                "model": "test",
                "stopReason": "stop",
                "content": [{"type": "text", "text": text}],
            },
        )
        send(type="agent_settled", aborted=False)
    elif cmd == "prompt":
        mode = req["message"].startswith("/agentx-mode")
        send(
            id=req["id"],
            type="response",
            command=cmd,
            success=True,
            data={"disposition": "handled" if mode else "started"},
        )
        if not mode and req["message"].endswith("timeline-test"):
            for idx, text in enumerate(["检查完毕", "修复完成"]):
                send(type="tool_execution_start", toolCallId=str(idx), toolName="read")
                send(type="tool_execution_end", toolCallId=str(idx), toolName="read", result={})
                if idx:
                    wait_for_browser("pi")
                send(type="message_start", message={"role": "assistant"})
                send(type="message_update", assistantMessageEvent={"type": "text_delta", "delta": text})
                send(type="message_end", message={"role": "assistant", "stopReason": "toolUse" if not idx else "stop",
                                                  "content": [{"type": "text", "text": text}]})
            send(type="agent_settled", aborted=False)
            continue
        if not mode:
            send(
                type="extension_ui_request",
                id="pick",
                method="select",
                title="Choose report format",
                options=["Plain", "Markdown"],
            )
    else:
        send(id=req["id"], type="response", command=cmd, success=True, data=state)
