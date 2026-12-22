import {
  MAX_WORKSPACE_UPLOAD_BATCH_BYTES,
  MAX_WORKSPACE_UPLOAD_FILE_BYTES,
  MAX_WORKSPACE_UPLOAD_FILES,
  type WorkspaceUploadResponse,
} from "../schema.ts";

export interface WorkspaceUploadItem {
  file: File;
  relativePath: string;
}

export interface WorkspaceUploadConflict {
  targetDir: string;
  items: WorkspaceUploadItem[];
  conflicts: string[];
}

export class UploadConflictError extends Error {
  readonly conflicts: string[];

  constructor(conflicts: string[], message?: string) {
    super(
      message ||
        (conflicts.length === 1
          ? `File already exists: ${conflicts[0]}`
          : `${conflicts.length} files already exist`),
    );
    this.name = "UploadConflictError";
    this.conflicts = conflicts;
  }
}

interface WebkitFileSystemEntry {
  readonly isFile: boolean;
  readonly isDirectory: boolean;
  readonly name: string;
}

interface WebkitFileSystemFileEntry extends WebkitFileSystemEntry {
  file(success: (file: File) => void, error?: (err: unknown) => void): void;
}

interface WebkitFileSystemDirectoryReader {
  readEntries(
    success: (entries: WebkitFileSystemEntry[]) => void,
    error?: (err: unknown) => void,
  ): void;
}

interface WebkitFileSystemDirectoryEntry extends WebkitFileSystemEntry {
  createReader(): WebkitFileSystemDirectoryReader;
}

type DataTransferItemWithEntry = DataTransferItem & {
  webkitGetAsEntry?: () => WebkitFileSystemEntry | null;
};

export function hasDraggedExternalFiles(
  dataTransfer: DataTransfer | null | undefined,
  isInternalDrag: boolean,
): boolean {
  if (isInternalDrag || !dataTransfer) return false;
  return Array.from(dataTransfer.types ?? []).includes("Files");
}

export function filesFromInputList(
  files: FileList | ReadonlyArray<File> | null | undefined,
): WorkspaceUploadItem[] {
  if (!files) return [];
  const items: WorkspaceUploadItem[] = [];
  for (const file of Array.from(files)) {
    const rel =
      typeof file.webkitRelativePath === "string" && file.webkitRelativePath.length > 0
        ? file.webkitRelativePath
        : file.name;
    if (rel) items.push({ file, relativePath: rel });
  }
  return items;
}

async function collectFromFsEntry(
  entry: WebkitFileSystemEntry,
  prefix: string,
): Promise<WorkspaceUploadItem[]> {
  const relPath = prefix ? `${prefix}/${entry.name}` : entry.name;
  if (entry.isFile) {
    const fileEntry = entry as WebkitFileSystemFileEntry;
    const file = await new Promise<File>((resolve, reject) => {
      fileEntry.file(resolve, reject);
    });
    return relPath ? [{ file, relativePath: relPath }] : [];
  }
  if (entry.isDirectory) {
    const reader = (entry as WebkitFileSystemDirectoryEntry).createReader();
    const children: WebkitFileSystemEntry[] = [];
    while (true) {
      const batch = await new Promise<WebkitFileSystemEntry[]>((resolve, reject) => {
        reader.readEntries(resolve, reject);
      });
      if (batch.length === 0) break;
      children.push(...batch);
    }
    children.sort((a, b) => a.name.localeCompare(b.name));
    const nested: WorkspaceUploadItem[] = [];
    for (const child of children) {
      nested.push(...(await collectFromFsEntry(child, relPath)));
    }
    return nested;
  }
  return [];
}

/**
 * Extracts dropped files (and recursively traverses dropped folders when supported).
 * Snapshots DataTransfer synchronously before awaiting because browsers clear DataTransfer post-event.
 */
export async function extractDroppedUploadItems(
  dataTransfer: DataTransfer | null | undefined,
): Promise<WorkspaceUploadItem[]> {
  if (!dataTransfer) return [];
  const fallbackFiles = filesFromInputList(dataTransfer.files);
  const rawItems = Array.from(dataTransfer.items ?? []);
  if (rawItems.length === 0) return fallbackFiles;

  const snapshots = rawItems
    .filter((item) => item.kind === "file")
    .map((item) => {
      const withEntry = item as DataTransferItemWithEntry;
      return {
        entry:
          typeof withEntry.webkitGetAsEntry === "function" ? withEntry.webkitGetAsEntry() : null,
        file: typeof item.getAsFile === "function" ? item.getAsFile() : null,
      };
    });

  const collected: WorkspaceUploadItem[] = [];
  for (const snap of snapshots) {
    if (snap.entry) {
      collected.push(...(await collectFromFsEntry(snap.entry, "")));
    } else if (snap.file) {
      collected.push(...filesFromInputList([snap.file]));
    }
  }

  return collected.length > 0 ? collected : fallbackFiles;
}

export function ancestorDirsToExpand(
  targetDir: string,
  uploadedPaths: ReadonlyArray<string>,
  maxDirs = 12,
): string[] {
  const dirs = new Set<string>();
  const addAncestors = (dirPath: string) => {
    const parts = dirPath.split("/").filter(Boolean);
    let current = "";
    for (const part of parts) {
      current = current ? `${current}/${part}` : part;
      if (dirs.size < maxDirs) dirs.add(current);
    }
  };

  if (targetDir) addAncestors(targetDir);
  if (uploadedPaths.length <= maxDirs) {
    for (const p of uploadedPaths) {
      const slashIdx = p.lastIndexOf("/");
      if (slashIdx > 0) addAncestors(p.slice(0, slashIdx));
    }
  }
  return Array.from(dirs);
}

export interface PostWorkspaceUploadOptions {
  baseUrl?: string;
  token?: string | null;
  workspaceId: string;
  targetDir: string;
  items: ReadonlyArray<WorkspaceUploadItem>;
  overwrite?: boolean;
  maxFileBytes?: number;
  maxBatchBytes?: number;
  maxFiles?: number;
}

export async function postWorkspaceUpload(
  opts: PostWorkspaceUploadOptions,
): Promise<WorkspaceUploadResponse> {
  const baseUrl = (opts.baseUrl ?? "/api/plugins/workspace-files").replace(/\/+$/, "");
  const maxFileBytes = opts.maxFileBytes ?? MAX_WORKSPACE_UPLOAD_FILE_BYTES;
  const maxBatchBytes = opts.maxBatchBytes ?? MAX_WORKSPACE_UPLOAD_BATCH_BYTES;
  const maxFiles = opts.maxFiles ?? MAX_WORKSPACE_UPLOAD_FILES;

  if (opts.items.length > maxFiles) {
    throw new Error(`Cannot upload more than ${maxFiles} files at once`);
  }

  const form = new FormData();
  form.append("targetDir", opts.targetDir);
  form.append("overwrite", opts.overwrite ? "true" : "false");

  let totalBytes = 0;
  for (const item of opts.items) {
    if (item.file.size > maxFileBytes) {
      throw new Error(`File "${item.relativePath}" exceeds ${maxFileBytes} byte upload limit`);
    }
    totalBytes += item.file.size;
    if (totalBytes > maxBatchBytes) {
      throw new Error(`Upload batch exceeds ${maxBatchBytes} byte limit`);
    }
    form.append("files", item.file);
    form.append("paths", item.relativePath);
  }

  const headers = new Headers();
  if (opts.token) headers.set("authorization", `Bearer ${opts.token}`);

  const url = `${baseUrl}/workspaces/${encodeURIComponent(opts.workspaceId)}/upload`;
  const res = await fetch(url, {
    method: "POST",
    headers,
    body: form,
  });

  if (res.status === 409) {
    let conflicts: string[] = [];
    let message: string | undefined;
    try {
      const payload = (await res.json()) as { conflicts?: unknown; message?: unknown };
      if (Array.isArray(payload.conflicts)) {
        conflicts = payload.conflicts.filter((v): v is string => typeof v === "string");
      }
      if (typeof payload.message === "string") message = payload.message;
    } catch {
      // ignore malformed conflict payload
    }
    throw new UploadConflictError(
      conflicts.length > 0 ? conflicts : opts.items.map((i) => i.relativePath),
      message,
    );
  }

  if (!res.ok) {
    let detail = `Upload failed (${res.status})`;
    try {
      const payload = (await res.json()) as { message?: unknown; error?: unknown };
      if (typeof payload.message === "string" && payload.message.trim()) {
        detail = payload.message;
      } else if (typeof payload.error === "string" && payload.error.trim()) {
        detail = payload.error;
      }
    } catch {
      // keep fallback HTTP error
    }
    throw new Error(detail);
  }

  return (await res.json()) as WorkspaceUploadResponse;
}
