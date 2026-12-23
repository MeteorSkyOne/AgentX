import { afterEach, beforeAll, describe, expect, test } from "bun:test";
import type { Attachment } from "@agentx/protocol";
import { installDomTestEnvironment, stubFetch } from "./setup-dom.ts";

const { downloads: saved } = installDomTestEnvironment();

let rtl: typeof import("@testing-library/react/pure");

beforeAll(async () => {
  rtl = await import("@testing-library/react/pure");
});

describe("MessageAttachments & AttachmentLightbox", () => {
  const origCreateObjectUrl = URL.createObjectURL;
  const origRevokeObjectUrl = URL.revokeObjectURL;

  afterEach(() => {
    URL.createObjectURL = origCreateObjectUrl;
    URL.revokeObjectURL = origRevokeObjectUrl;
  });

  test("fetches image attachments with Bearer auth, creates Blob URL, opens pan-zoom lightbox, and revokes on unmount", async () => {
    const { MessageAttachments } = await import("../src/components/chat/MessageAttachments.tsx");
    const { nextImagePreviewPan, nextImagePreviewScale } = await import(
      "../src/components/chat/AttachmentLightbox.tsx"
    );

    expect(nextImagePreviewScale(1, -120)).toBeGreaterThan(1);
    expect(nextImagePreviewScale(1, 5000)).toBe(0.25);
    expect(nextImagePreviewPan({ x: 10, y: 10 }, 5, -5, 1)).toEqual({ x: 0, y: 0 });
    expect(nextImagePreviewPan({ x: 10, y: 10 }, 5, -5, 2)).toEqual({ x: 15, y: 5 });

    const fetchedAuths: Array<string | null> = [];
    const createdUrls: string[] = [];
    const revokedUrls: string[] = [];
    let urlCounter = 0;

    URL.createObjectURL = () => {
      urlCounter += 1;
      const u = `blob:att-img-${urlCounter}`;
      createdUrls.push(u);
      return u;
    };
    URL.revokeObjectURL = (u: string) => {
      revokedUrls.push(u);
    };

    const customFetch = (async (_input: string | Request | URL, init?: RequestInit) => {
      fetchedAuths.push(new Headers(init?.headers).get("authorization"));
      return new Response(new Uint8Array([137, 80, 78, 71]), {
        status: 200,
        headers: { "Content-Type": "image/png" },
      });
    }) as typeof fetch;

    const imageAtt: Attachment = {
      id: "att_img_1",
      messageId: "msg_1",
      filename: "diagram.png",
      contentType: "image/png",
      kind: "image",
      sizeBytes: 2048,
      createdAt: 1000,
    };

    const { getByRole, getByTestId, unmount } = rtl.render(
      <MessageAttachments
        attachments={[imageAtt]}
        getToken={() => "tok_secret"}
        customFetch={customFetch}
      />,
    );

    await rtl.waitFor(() => {
      expect(getByRole("button", { name: "Preview diagram.png" })).toBeTruthy();
    });
    expect(fetchedAuths).toEqual(["Bearer tok_secret"]);
    expect(createdUrls).toEqual(["blob:att-img-1"]);

    // Never leak token into img src
    const thumb = getByRole("img", { name: "diagram.png" });
    expect(thumb.getAttribute("src")).toBe("blob:att-img-1");

    // Open lightbox & zoom with wheel
    rtl.fireEvent.click(getByRole("button", { name: "Preview diagram.png" }));
    await rtl.waitFor(() => {
      expect(getByTestId("image-preview-canvas")).toBeTruthy();
    });
    const canvas = getByTestId("image-preview-canvas");
    rtl.fireEvent.wheel(canvas, { deltaY: -200 });
    const zoomedImg = getByTestId("image-preview-image");
    expect(Number(zoomedImg.style.transform.match(/scale\(([\d.]+)\)/)?.[1])).toBeGreaterThan(1);

    // Drag when zoomed in (button 0) and release
    rtl.fireEvent.pointerDown(canvas, { button: 0, pointerId: 1, clientX: 100, clientY: 100 });
    rtl.fireEvent.pointerMove(canvas, { pointerId: 1, clientX: 140, clientY: 120 });
    expect(zoomedImg.style.transform).toContain("translate(40px, 20px)");
    rtl.fireEvent.pointerUp(canvas, { pointerId: 1 });
    rtl.fireEvent.pointerMove(canvas, { pointerId: 1, clientX: 160, clientY: 140 });
    expect(zoomedImg.style.transform).toContain("translate(40px, 20px)");
    // Wheel zoom back out to <= 1 resets pan
    rtl.fireEvent.wheel(canvas, { deltaY: 1000 });
    expect(zoomedImg.getAttribute("style")).toContain("translate(0px, 0px)");
    rtl.fireEvent.click(getByRole("button", { name: "Close" }));

    // Image download triggers fetch
    rtl.fireEvent.click(getByRole("button", { name: "Download attachment" }));
    await rtl.waitFor(() => expect(saved).toEqual(["diagram.png"]));
    expect(fetchedAuths).toEqual(["Bearer tok_secret", "Bearer tok_secret"]);
    expect(window.location.origin).toBe("http://localhost");

    unmount();
    expect(revokedUrls).toContain("blob:att-img-1");

    // Image fetch error renders error banner
    const failImgFetch = stubFetch(async () => new Response("nope", { status: 500 }));
    const { getByText: getErrText } = rtl.render(
      <MessageAttachments
        attachments={[imageAtt]}
        getToken={() => "tok_secret"}
        customFetch={failImgFetch}
      />,
    );
    await rtl.waitFor(() => {
      expect(getErrText(/HTTP 500/)).toBeTruthy();
    });
  });

  test("previews text/json attachments in modal, downloads, and surfaces fetch errors", async () => {
    const { MessageAttachments } = await import("../src/components/chat/MessageAttachments.tsx");

    let failNext = false;
    const downloads: string[] = [];
    const customFetch = stubFetch(async (input) => {
      const url = new URL(input instanceof Request ? input.url : input, "http://localhost");
      const download = url.searchParams.get("download") === "1";
      if (download) downloads.push(url.pathname);
      if (failNext) {
        return download
          ? new Response("Bad gateway", { status: 502 })
          : new Response("Forbidden", { status: 403 });
      }
      return new Response('{"hello":"world"}', {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    });

    const jsonAtt: Attachment = {
      id: "att_json_1",
      messageId: "msg_1",
      filename: "config.json",
      contentType: "application/json",
      kind: "text",
      sizeBytes: 17,
      createdAt: 1000,
    };

    const binAtt: Attachment = {
      id: "att_bin_1",
      messageId: "msg_1",
      filename: "archive.bin",
      contentType: "application/octet-stream",
      kind: "file",
      sizeBytes: 1024 * 1024,
      createdAt: 1000,
    };

    const origCreate = URL.createObjectURL;
    const origRevoke = URL.revokeObjectURL;
    URL.createObjectURL = () => "blob:dl-json";
    URL.revokeObjectURL = () => {};

    try {
      const { getAllByRole, getByRole, getByText } = rtl.render(
        <MessageAttachments
          attachments={[jsonAtt, binAtt]}
          getToken={() => "tok_secret"}
          customFetch={customFetch}
        />,
      );

      rtl.fireEvent.click(getAllByRole("button", { name: "Preview attachment" })[0] as HTMLElement);
      await rtl.waitFor(() => {
        expect(getByText('{"hello":"world"}')).toBeTruthy();
      });
      rtl.fireEvent.click(getByRole("button", { name: "Close" }));

      // Download succeeds
      rtl.fireEvent.click(
        getAllByRole("button", { name: "Download attachment" })[0] as HTMLElement,
      );
      await rtl.waitFor(() => expect(saved).toEqual(["config.json"]));
      expect(downloads).toEqual(["/api/core/attachments/att_json_1/content"]);

      // Error surfaces on failed preview/download
      failNext = true;
      rtl.fireEvent.click(getAllByRole("button", { name: "Preview attachment" })[0] as HTMLElement);
      await rtl.waitFor(() => {
        expect(getByText(/HTTP 403/)).toBeTruthy();
      });
      rtl.fireEvent.click(
        getAllByRole("button", { name: "Download attachment" })[0] as HTMLElement,
      );
      await rtl.waitFor(() => {
        expect(getByText(/HTTP 502/)).toBeTruthy();
      });
      expect(downloads).toHaveLength(2);
      expect(saved).toEqual(["config.json"]);
    } finally {
      URL.createObjectURL = origCreate;
      URL.revokeObjectURL = origRevoke;
    }
  });
});
