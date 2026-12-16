from ui import navigate


def run(s):
    page = s.page
    # 7. Verify settings.sections tabs for notifications and mcp-bridge in AccountSettingsDialog
    navigate(page, "Account settings")
    settings_dlg2 = page.get_by_role("dialog", name="Account & Workspace Settings")
    settings_dlg2.wait_for(timeout=5000)
    settings_dlg2.get_by_role("tab", name="Notifications").click()
    settings_dlg2.get_by_test_id("settings-section-notifications").wait_for(timeout=5000)
    settings_dlg2.get_by_role("tab", name="MCP & Tools").click()
    settings_dlg2.get_by_test_id("settings-section-mcp-bridge").wait_for(timeout=5000)
    page.keyboard.press("Escape")
    settings_dlg2.wait_for(state="detached", timeout=5000)
