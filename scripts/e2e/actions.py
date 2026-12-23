from playwright.sync_api import expect
from ui import navigate


def button(scope, label):
    return scope.get_by_role("button", name=label, exact=True)


def press(s, locator):
    if s.mobile:
        locator.tap()
    else:
        locator.click()


def composer(s):
    return s.page.get_by_label("Message", exact=True)


def send(s, body):
    composer(s).fill(body)
    press(s, button(s.page.locator("form").filter(has=composer(s)), "Send"))
    expect(composer(s)).to_have_value("")


def row(s, body):
    return s.page.locator("[data-message-id]").filter(
        has=s.page.get_by_test_id("message-body").get_by_text(body, exact=True)
    )


def expect_saved_reply(s, text):
    # Check persistence and uniqueness separately so a preview alone cannot pass.
    expect(row(s, text)).to_be_visible()
    expect(s.page.get_by_text(text, exact=True)).to_have_count(1)


def solo(s):
    channel = s.new_channel("solo", [s.bot1])
    s.reload(wait_until="domcontentloaded")
    navigate(s.page, "# solo")
    expect(composer(s)).to_be_enabled()
    return f"conversations/channel/{channel['id']}/messages"


def close_panel(s, label):
    press(s, button(s.page, "Close sheet" if s.mobile else label))


def provider_channel(s, provider):
    agent = s.api(
        f"orgs/{s.org_id}/agents",
        {
            "kind": provider,
            "name": "Provider",
            "handle": "provider",
            "configWorkspaceId": s.ws_id,
            "defaultWorkspaceId": s.ws_id,
        },
    )
    channel = s.new_channel("provider", [agent])
    s.reload()
    navigate(s.page, "# provider")
    return f"conversations/channel/{channel['id']}/messages"
