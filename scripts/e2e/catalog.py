from typing import NamedTuple


class Case(NamedTuple):
    module: str
    device: str = "both"
    setup: str = "standard"
    webkit: bool = False
    # Relative duration, not a timeout. Start long flows first and leave
    # quick checks (0) to fill gaps as parallel workers finish.
    weight: int = 1


CASES = [
    Case("signin", "desktop", "empty", weight=2),
    Case("web_assets", webkit=True, weight=0),
    Case("dual_cancel", webkit=True),
    Case("reconnect"),
    Case("reconnect_race", weight=2),
    Case("pagination", weight=2),
    Case("files", "desktop", weight=3),
    Case("terminal", "desktop", weight=4),
    Case("settings", weight=2),
    Case("management", weight=2),
    Case("chat", weight=3),
    Case("forum", weight=2),
    Case("responsive", "desktop", weight=0),
    Case("preferences", weight=0),
    Case("roadmap", weight=2),
    Case("scheduler", weight=2),
    Case("metrics"),
    Case("notifications", weight=3),
    Case("diagrams", weight=2),
    Case("diagram_pages", weight=2),
    Case("diagram_conflict", weight=2),
    Case("diagram_saves", weight=2),
    Case("diagram_retry"),
    Case("diagram_filters", weight=2),
    Case("diagram_render", weight=2),
    Case("mcp", weight=2),
    Case("extensions", "desktop", weight=3),
    Case("migration", setup="migrated", weight=2),
    Case("messaging", "mobile", "dense"),
    Case("drawer", "mobile", "dense"),
    Case("thread", "mobile", "dense"),
    Case("sheets", "mobile", "dense", webkit=True),
    Case("editor", "mobile", "dense", weight=2),
    Case("dock", "mobile", "dense"),
    Case("layouts", "mobile", "dense", weight=2),
    Case("narrow", "mobile", "dense", webkit=True, weight=0),
    Case("resize", "mobile", "dense", weight=0),
    Case("timeline", "mobile", "dense"),
    Case("input_methods", webkit=True, weight=0),
    Case("drafts", webkit=True),
    Case("delivery", weight=0),
    Case("quotes", webkit=True, weight=0),
    Case("queue_edit", webkit=True),
    Case("queue_stop", webkit=True),
    Case("mentions", webkit=True, weight=2),
    Case("agent_schedule", webkit=True),
    Case("steering", webkit=True),
    Case("failure_retry", webkit=True),
    Case("background", webkit=True),
    Case("agents", webkit=True),
    Case("forum_members", webkit=True),
    Case("team", webkit=True),
    Case("switch_account"),
    Case("plugin_lifecycle", "mobile", weight=2),
    Case("onboarding", "mobile", "empty", webkit=True, weight=2),
    Case("prompt_schedule"),
    Case("workspace", weight=3),
    Case("git_changes", "mobile"),
    Case("terminal_tabs"),
    Case("notes", webkit=True, weight=2),
    Case("pi_selection"),
    Case("agy_permissions"),
    Case("agy_recovery", weight=3),
    Case("reply_order", weight=3),
]
