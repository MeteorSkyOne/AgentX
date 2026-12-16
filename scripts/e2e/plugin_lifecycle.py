from actions import button, press
from playwright.sync_api import expect
from ui import navigate, open_view


def run(s):
    page = s.page
    open_view(page, "Ext Widget")
    expect(page.get_by_test_id("ext-widget-page")).to_contain_text("External Widget Loaded")
    card = page.get_by_test_id("plugin-card-e2e-ext-widget")
    form = page.get_by_test_id("plugin-config-form-e2e-ext-widget")
    for initial in (True, False):
        navigate(page, "Account settings")
        press(s, page.get_by_role("tab", name="Plugins", exact=True))
        expect(card).to_contain_text("active")
        press(s, button(card, "Configure"))
        greeting = form.get_by_label("Greeting")
        if initial:
            greeting.fill("Mobile configuration")
            press(s, button(form, "Save Config"))
            expect(form).to_contain_text("Configuration saved")
            page.reload()
        else:
            expect(greeting).to_have_value("Mobile configuration")
    press(s, button(card, "Disable"))
    expect(card).to_contain_text("stopped")
    press(s, button(card, "Enable"))
    expect(card).to_contain_text("active")
    navigate(page, "# alice-secret")
    open_view(page, "Ext Widget")
    expect(page.get_by_test_id("ext-widget-page")).to_contain_text("External Widget Loaded")
