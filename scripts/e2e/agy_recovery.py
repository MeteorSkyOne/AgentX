"""Exercise a broken ACP pipe, transcript wakeup and restart of the isolated kernel."""

import json
import re
from pathlib import Path

from actions import provider_channel, row, send
from fixture import server
from playwright.sync_api import expect
from ui import navigate, wait_until


def run(s):
    path = provider_channel(s, "agy")
    active = path.removesuffix("messages") + "active-runs"
    send(s, "disconnect")
    # covers: plugins/runtime-agy/src/rpc.ts plugins/runtime-agy/src/session.ts packages/kernel/src/services/orchestrator-failure.ts
    expect(row(s, "Response before disconnection")).to_contain_text("agy acp stdout closed")
    log = Path(s.tmp_dir, "kernel.log")

    def process_events():
        return [json.loads(line) for line in log.read_text().splitlines()
                if line.startswith('{"source":"runtime-process"')]

    wait_until(lambda: any(e["event"] == "exit" for e in process_events()), desc="ACP exit logged")
    events = process_events()
    names = [e["event"] for e in events]
    # covers: packages/plugin-sdk/src/process.ts packages/plugin-sdk/src/process-kill.ts plugins/runtime-agy/src/rpc.ts
    assert names.index("stdout closed") < names.index("retire") < names.index("signal") < names.index("exit")
    closed = events[names.index("stdout closed")]
    assert closed["busy"] and closed["alive"] and closed["stdoutBytes"] > 0
    assert closed["method"] == "session/prompt" and closed["sessionKey"].split(":")[1] in path
    assert events[names.index("retire")]["caller"] and events[names.index("signal")]["signal"] == "SIGTERM"
    assert len({e["pid"] for e in events}) == 1 and "Response before disconnection" not in str(events)
    send(s, "resume")
    # covers: plugins/runtime-agy/src/rpc.ts plugins/runtime-agy/src/session.ts plugins/runtime-agy/src/updates.ts packages/kernel/src/services/orchestrator-attempt.ts
    expect(row(s, "Session restored")).to_be_visible()

    logs = Path(s.tmp_dir, ".gemini/antigravity-cli/brain/test-session/.system_generated/logs")
    logs.mkdir(parents=True, exist_ok=True)

    def append(step):
        with (logs / "transcript_full.jsonl").open("a") as transcript:
            print(json.dumps(step), file=transcript)

    append({"step_index": 1, "type": "SYSTEM_MESSAGE", "content": "Local job finished"})
    live = s.page.locator("[data-agent-id]").filter(has_text="streaming...")
    # covers: packages/kernel/src/services/orchestrator-background-runner.ts packages/web-core/src/components/chat/ProcessTimeline.tsx
    expect(live).to_contain_text("Working ")
    wait_until(lambda: s.api(active)[0]["elapsedMs"] >= 1000, desc="background elapsed time")
    append({"step_index": 2, "type": "PLANNER_RESPONSE", "content": "Checking job output",
            "tool_calls": [{"id": "local", "name": "read_file"}]})
    append({"step_index": 3, "type": "GENERIC", "content": "ok"})
    append({"step_index": 4, "type": "PLANNER_RESPONSE", "content": "Local job result"})
    # covers: plugins/runtime-agy/src/background-turns.ts packages/web-core/src/components/chat/subagentGrouping.ts
    expect(row(s, "Local job result").get_by_test_id("message-body")).to_have_text(["Checking job output", "Local job result"])
    # covers: packages/kernel/src/services/orchestrator-background-runner.ts
    expect(row(s, "Local job result")).to_contain_text("Working ")
    messages = s.api(path)
    # covers: packages/kernel/src/services/orchestrator-background-runner.ts plugins/runtime-agy/src/rpc.ts
    assert len(messages) == 5 and messages[-1]["metadata"]["metrics"]["durationMs"] >= 1000

    s.page.evaluate("""() => {
        window.runEvents = [];
        for (const socket of window.__testSockets) socket.addEventListener("message", event => {
            const frame = JSON.parse(event.data);
            if (["run.started", "run.delta"].includes(frame.type)) window.runEvents.push(frame.payload);
        });
    }""")
    send(s, "deploy")
    # covers: plugins/runtime-agy/src/updates.ts packages/kernel/src/services/orchestrator-stream.ts
    expect(live).to_contain_text("Preparing deployment")
    initial = s.api(active)[0]
    events = s.page.evaluate("window.runEvents")
    # covers: packages/protocol/src/events.ts packages/kernel/src/services/orchestrator-runner.ts packages/kernel/src/services/orchestrator-stream.ts
    assert len(events) >= 2 and all(e["startedAt"] == initial["startedAt"] and e["elapsedMs"] >= 0 for e in events)
    wait_until(lambda: s.api(active)[0]["elapsedMs"] >= 2200, desc="elapsed time before reload")
    # Simulate a different device with its wall clock an hour ahead.
    s.page.add_init_script("const wall = Date.now; Date.now = () => wall() + 3600000;")
    s.reload()
    clock = live.get_by_text(re.compile("^Working "))
    # covers: packages/web-core/src/components/chat/ProcessTimeline.tsx packages/web-core/src/stores/streamMerge.ts
    expect(clock).to_be_visible()
    restored = s.api(active)[0]
    snapshots = [json.loads(line) for line in log.read_text().splitlines()
                 if line.startswith('{"source":"runtime-run"')]
    # covers: packages/kernel/src/services/orchestrator-helpers.ts
    assert any(e["event"] == "active-runs read" and e["runId"] == initial["runId"]
               and e["sessionKey"] == closed["sessionKey"] for e in snapshots)
    # covers: packages/kernel/src/services/orchestrator-helpers.ts packages/kernel/src/services/orchestrator-stream.ts
    assert restored["startedAt"] == initial["startedAt"] and restored["elapsedMs"] >= 2200
    seconds = float(clock.inner_text().removeprefix("Working ").removesuffix("s"))
    # covers: packages/web-core/src/stores/streamStoreReducers.ts packages/web-core/src/stores/streamMerge.ts packages/web-core/src/components/chat/ProcessTimeline.tsx
    assert seconds >= 2 and abs(seconds - restored["elapsedMs"] / 1000) < 2

    s.page.goto("about:blank")
    s.server_process.terminate()
    s.server_process.wait(timeout=10)
    with server(s.tmp_dir, s.tmp_dir) as wait_ready:
        s.base_url, _, s.server_process = wait_ready()
        s.visit(s.alice_token)
        navigate(s.page, "# provider")
        # covers: packages/kernel/src/services/orchestrator-runner.ts packages/kernel/src/services/orchestrator-stream.ts packages/kernel/src/services/orchestrator-failure.ts
        expect(row(s, "Preparing deployment")).to_contain_text("Server shutdown interrupted this response.")
        old, reply = s.api(path)[-2:]
        # covers: packages/kernel/src/services/orchestrator-failure.ts packages/kernel/src/services/orchestrator-helpers.ts
        assert reply["replyToId"] == old["id"] and reply["metadata"]["metrics"]["durationMs"] >= restored["elapsedMs"]
        s.page.goto("about:blank")
