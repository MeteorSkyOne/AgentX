from actions import button, press
from playwright.sync_api import expect
from ui import navigate, open_view


def run(s):
    page = s.page
    open_view(page, "Notes")
    view = page.get_by_test_id("example-notes-view")
    title = view.get_by_placeholder("Note title")
    body = view.get_by_placeholder("Body")
    title.fill("  ")
    press(s, button(view, "Add Note"))
    expect(view.get_by_role("listitem")).to_have_count(0)
    title.fill("Release notes")
    body.fill("第一行 <em>literal text</em>")
    press(s, button(view, "Add Note"))
    item = view.get_by_role("listitem").filter(has_text="Release notes")
    expect(item).to_contain_text("<em>literal text</em>")
    expect(title).to_have_value("")
    expect(body).to_have_value("")
    navigate(page, "# alice-secret")
    s.reload()
    open_view(page, "Notes")
    expect(item).to_contain_text("第一行")
    press(s, button(item, "Delete"))
    expect(view).to_contain_text("0 notes")
    expect(item).to_have_count(0)
    navigate(page, "# alice-secret")
    s.reload()
    with page.expect_response("**/api/plugins/example-notes/notes") as refreshed:
        open_view(page, "Notes")
    # covers: plugins/example-notes/src/web/NotesView.tsx
    assert refreshed.value.ok and refreshed.value.json()["notes"] == []
    expect(view).to_contain_text("0 notes")
