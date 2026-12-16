#!/usr/bin/env python3
"""Local Pi RPC peer that requires an extension UI selection before replying."""

import json
import sys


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
