#!/usr/bin/env python3
"""Local Claude stream-json protocol with a background shell task and a real output file."""

import json
import os
import re
import sys
from pathlib import Path

from reply_peer import wait_for_browser


def send(**payload):
    print(json.dumps(payload), flush=True)


sid = "e2e-claude"
task = "e2e_shell"
for line in sys.stdin:
    req = json.loads(line)
    if req["type"] == "user":
        send(type="system", subtype="init", session_id=sid)
        if "timeline-test" in str(req["message"]):
            send(type="assistant", message={"content": [
                {"type": "tool_use", "id": "t1", "name": "Read"},
                {"type": "text", "text": "检查完毕"},
                {"type": "tool_use", "id": "t2", "name": "Edit"},
            ]})
            wait_for_browser("claude")
            send(type="assistant", message={"content": [{"type": "text", "text": "修复完成"}]})
            send(type="result", subtype="success", result="修复完成", session_id=sid)
            continue
        workspace = re.sub("[^a-zA-Z0-9]", "-", os.getcwd())
        path = Path(os.environ["TMPDIR"], f"claude-{os.getuid()}", workspace, sid, "tasks")
        path.mkdir(parents=True, exist_ok=True)
        (path / f"{task}.output").write_text("background output from local provider")
        send(
            type="system",
            subtype="task_started",
            task_id=task,
            description="Build docs",
            task_type="local_bash",
            tool_use_id="example",
            is_backgrounded=True,
        )
        send(type="assistant", message={"content": [{"type": "text", "text": "Task started"}]})
        send(type="result", subtype="success", result="Task started", session_id=sid)
    elif req["type"] == "control_request":
        send(type="control_response", response={"subtype": "success", "request_id": req["request_id"]})
        if req["request"]["subtype"] == "stop_task":
            send(
                type="system",
                subtype="task_notification",
                task_id=req["request"]["task_id"],
                status="stopped",
                summary="Task stopped",
            )
