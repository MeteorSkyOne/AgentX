"""Loading a channel image must not cut off a reply in another project."""

import base64
from pathlib import Path

from actions import provider_channel, row, send
from playwright.sync_api import expect
from ui import navigate


def run(s):
    other = s.api(f"orgs/{s.org_id}/projects", {"name": "Pictures", "workspaceId": s.ws_id})
    s.api(f"projects/{other['id']}/channels", {"name": "gallery", "type": "text"})
    s.reload()
    navigate(s.page, "Pictures")
    navigate(s.page, "# gallery")
    # Exercise a multi-chunk download using a tiny valid PNG with padding.
    png = base64.b64decode(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII="
    ).ljust(1_648_543, b"\0")
    s.page.locator('input[type="file"]').set_input_files(
        {"name": "photo.png", "mimeType": "image/png", "buffer": png}
    )
    send(s, "image")
    preview = s.page.get_by_label("Preview photo.png")
    expect(preview).to_be_visible()
    navigate(s.page, "AliceProject")
    path = provider_channel(s, "agy")
    send(s, "attachment-test")
    expect(s.page.get_by_text("Reading", exact=True)).to_be_visible()

    for _ in range(2):
        with s.page.expect_response(lambda r: "/attachments/" in r.url and "/content" in r.url) as image:
            navigate(s.page, "Pictures")
            navigate(s.page, "# gallery")
        # covers: packages/kernel/src/http-messages.ts
        assert image.value.ok and image.value.body() == png
        expect(preview).to_be_visible()
        navigate(s.page, "AliceProject")
        navigate(s.page, "# provider")
    # Wait for a new chunk before allowing the final write. Coalescing both
    # writes into a single read could mask an EOF on the following read.
    Path(s.tmp_dir, "release-image").touch()
    expect(s.page.get_by_text("Reading image", exact=True)).to_be_visible()
    Path(s.tmp_dir, "release-finish").touch()
    # covers: packages/kernel/src/http-messages.ts
    expect(row(s, "Reading image complete")).to_be_visible()
    assert not s.api(path)[-1]["metadata"].get("error")
