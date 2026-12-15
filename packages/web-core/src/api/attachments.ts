import { formatHttpErrorMessage } from "./httpError.ts";
import type { UploadProgress } from "./types.ts";

export function uploadMultipartWithProgress<T>(opts: {
  url: string;
  formData: FormData;
  token: string | null;
  onUploadProgress?: (progress: UploadProgress) => void;
  signal?: AbortSignal;
}): Promise<T> {
  const { url, formData, token, onUploadProgress, signal } = opts;

  return new Promise<T>((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    let settled = false;

    const cleanupSignal = () => {
      if (signal) {
        signal.removeEventListener("abort", onAbort);
      }
    };

    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      cleanupSignal();
      reject(err);
    };

    const onAbort = () => {
      xhr.abort();
      fail(new Error("Upload aborted"));
    };

    if (signal) {
      if (signal.aborted) {
        fail(new Error("Upload aborted"));
        return;
      }
      signal.addEventListener("abort", onAbort, { once: true });
    }

    xhr.open("POST", url);
    if (token) {
      xhr.setRequestHeader("Authorization", `Bearer ${token}`);
    }

    if (xhr.upload && onUploadProgress) {
      xhr.upload.onprogress = (ev) => {
        if (!ev.lengthComputable || ev.total <= 0) {
          onUploadProgress({ loaded: ev.loaded, total: 0, percent: 0 });
          return;
        }
        const percent = Math.min(100, Math.max(0, Math.round((ev.loaded / ev.total) * 100)));
        onUploadProgress({ loaded: ev.loaded, total: ev.total, percent });
      };
    }

    xhr.onload = () => {
      if (settled) return;
      settled = true;
      cleanupSignal();
      if (xhr.status < 200 || xhr.status >= 300) {
        reject(new Error(formatHttpErrorMessage(xhr.status, xhr.responseText, "Upload failed")));
        return;
      }
      try {
        resolve(JSON.parse(xhr.responseText) as T);
      } catch {
        reject(new Error("Invalid JSON response from upload"));
      }
    };

    xhr.onerror = () => {
      fail(new Error("Network error during upload"));
    };

    xhr.onabort = () => {
      fail(new Error("Upload aborted"));
    };

    xhr.send(formData);
  });
}

export async function fetchAttachmentBlob(
  baseUrl: string,
  attachmentId: string,
  getToken: () => string | null,
  customFetch?: typeof fetch,
  signal?: AbortSignal,
): Promise<Blob> {
  const fetcher = customFetch ?? fetch;
  const headers = new Headers();
  const token = getToken();
  if (token) {
    headers.set("authorization", `Bearer ${token}`);
  }
  const url = `${baseUrl.replace(/\/+$/, "")}/api/core/attachments/${encodeURIComponent(attachmentId)}/content`;
  const res = await fetcher(url, { headers, signal });
  if (!res.ok) {
    const errText = await res.text().catch(() => "");
    throw new Error(formatHttpErrorMessage(res.status, errText, "Failed to load attachment"));
  }
  return res.blob();
}

export async function downloadAttachment(
  baseUrl: string,
  attachment: { id: string; filename?: string },
  getToken: () => string | null,
  customFetch?: typeof fetch,
): Promise<void> {
  const fetcher = customFetch ?? fetch;
  const headers = new Headers();
  const token = getToken();
  if (token) {
    headers.set("authorization", `Bearer ${token}`);
  }
  const url = `${baseUrl.replace(/\/+$/, "")}/api/core/attachments/${encodeURIComponent(attachment.id)}/content?download=1`;
  const res = await fetcher(url, { headers });
  if (!res.ok) {
    const errText = await res.text().catch(() => "");
    throw new Error(formatHttpErrorMessage(res.status, errText, "Download failed"));
  }
  const blob = await res.blob();
  const objectUrl = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = objectUrl;
  link.download = attachment.filename || "attachment";
  link.style.display = "none";
  document.body.appendChild(link);
  link.click();
  link.remove();
  setTimeout(() => {
    URL.revokeObjectURL(objectUrl);
  }, 1000);
}
