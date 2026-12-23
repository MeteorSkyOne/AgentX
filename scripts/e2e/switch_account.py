from actions import button, composer, expect_saved_reply, press, send
from playwright.sync_api import expect
from ui import navigate, open_mobile_nav


def run(s):
    s.seed_bob()
    page = s.page
    send(s, "Alice private message")
    expect_saved_reply(s, "Alice private message")
    composer(s).fill("Alice draft")
    password = page.locator('input[name="password"]')
    for username in ("bob", "alice"):
        navigate(page, "Sign Out")
        expect(password).to_have_value("")
        assert not page.evaluate("localStorage.getItem('agentx_v2_token')")
        page.locator('input[name="username"]').fill(username)
        password.fill("alicepass")
        press(s, button(page, "Sign In"))
        if username == "bob":
            nav = open_mobile_nav(page) if s.mobile else page
            expect(nav.get_by_text("Bob Org" if s.mobile else "Bob", exact=True).first).to_be_visible()
            expect(button(nav, "# alice-secret")).to_have_count(0)
            expect(page.get_by_text("Alice private message")).to_have_count(0)
            if s.mobile:
                press(s, button(nav, "Close navigation"))
    expect(page.get_by_text("Alice private message", exact=True)).to_be_visible()
    expect(composer(s)).to_have_value("")
