import json
import sys
from pathlib import Path

from catalog import CASES
from fixture import execute

if __name__ == "__main__":
    module, device, engine, tmp, artifacts = sys.argv[1:6]
    case = next(c for c in CASES if c.module == module)
    source = str(Path(__file__).with_name(module + ".py").resolve())
    lines = set()

    def record(code, line):
        if code.co_filename == source:
            lines.add(line)
        # Each worker runs a single scenario. Only the first visit to a line matters.
        return sys.monitoring.DISABLE

    if "--record-lines" in sys.argv:
        monitor = sys.monitoring
        tool = monitor.COVERAGE_ID
        monitor.use_tool_id(tool, "AgentX E2E")
        monitor.register_callback(tool, monitor.events.LINE, record)
        monitor.set_events(tool, monitor.events.LINE)
    execute(case, device, engine, tmp, Path(artifacts))
    if "--record-lines" in sys.argv:
        monitor.set_events(tool, 0)
        Path(artifacts, "lines.json").write_text(json.dumps(sorted(lines)))
