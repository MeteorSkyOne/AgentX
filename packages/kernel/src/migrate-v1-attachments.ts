import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
} from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

export interface AttachmentMigrationSummary {
  copied: number;
  wouldCopy: number;
  missing: number;
  skipped: number;
}

export interface PlannedAttachmentCopy {
  attachmentId: string;
  sourcePath: string;
  relativeDestPath: string;
}

export interface AttachmentMigrationPlan {
  copies: PlannedAttachmentCopy[];
  rewrittenStoragePaths: Map<string, string>;
  summary: AttachmentMigrationSummary;
}

function isWithinDir(root: string, target: string): boolean {
  const rel = relative(root, target);
  return rel !== "" && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

function isSameOrNested(a: string, b: string): boolean {
  return a === b || isWithinDir(a, b) || isWithinDir(b, a);
}

export function validateSourceAttachmentsDir(attachmentsDir: string): string {
  const trimmed = attachmentsDir.trim();
  if (!trimmed || !existsSync(trimmed)) {
    throw new Error(`Source attachments directory does not exist: ${attachmentsDir}`);
  }
  const st = statSync(trimmed);
  if (!st.isDirectory()) {
    throw new Error(`Source attachments path is not a directory: ${attachmentsDir}`);
  }
  return realpathSync(trimmed);
}

export function assertDisjointAttachmentDirs(realSrcRoot: string, targetDir: string): string {
  const resolvedTarget = resolve(targetDir);
  const effectiveTarget = existsSync(resolvedTarget)
    ? realpathSync(resolvedTarget)
    : resolvedTarget;
  if (isSameOrNested(realSrcRoot, effectiveTarget)) {
    throw new Error(
      `Refusing to copy attachments: target directory "${targetDir}" overlaps with source directory "${realSrcRoot}"`,
    );
  }
  return resolvedTarget;
}

function buildSourceCandidates(realSrcRoot: string, rawStoragePath: string): string[] | null {
  const normalized = rawStoragePath.trim().replaceAll("\\", "/");
  if (!normalized || normalized.includes("\0")) return null;

  const segments = normalized.split("/");
  if (segments.includes("..")) return null;

  const candidates: string[] = [];
  const add = (p: string) => {
    if (p && !candidates.includes(p)) candidates.push(p);
  };

  if (isAbsolute(rawStoragePath)) {
    add(rawStoragePath);
    return candidates;
  }

  const trimmedRel = normalized.replace(/^\.\//, "");
  add(resolve(realSrcRoot, trimmedRel));

  if (trimmedRel.startsWith("attachments/")) {
    const afterAttachments = trimmedRel.slice("attachments/".length);
    if (afterAttachments) add(resolve(realSrcRoot, afterAttachments));
  }

  const nestedMarker = "/attachments/";
  const markerIdx = trimmedRel.indexOf(nestedMarker);
  if (markerIdx !== -1) {
    const afterNested = trimmedRel.slice(markerIdx + nestedMarker.length);
    if (afterNested) add(resolve(realSrcRoot, afterNested));
  }

  return candidates;
}

export function planAttachmentCopies(
  attachments: ReadonlyArray<{ id: string; storagePath: string }>,
  realSrcRoot: string,
  warnings: string[],
): AttachmentMigrationPlan {
  const copies: PlannedAttachmentCopy[] = [];
  const rewrittenStoragePaths = new Map<string, string>();
  const summary: AttachmentMigrationSummary = {
    copied: 0,
    wouldCopy: 0,
    missing: 0,
    skipped: 0,
  };

  for (const att of attachments) {
    const candidates = buildSourceCandidates(realSrcRoot, att.storagePath);
    if (!candidates) {
      summary.skipped += 1;
      warnings.push(
        `Attachment ${att.id}: unsafe or empty storage_path "${att.storagePath}"; file not copied`,
      );
      continue;
    }

    let matchedRealSource: string | null = null;
    let escapedRoot = false;

    for (const candidate of candidates) {
      let exists = false;
      try {
        lstatSync(candidate);
        exists = true;
      } catch {
        exists = false;
      }
      if (!exists) continue;

      let realCandidate: string;
      try {
        realCandidate = realpathSync(candidate);
      } catch {
        continue;
      }

      if (!isWithinDir(realSrcRoot, realCandidate)) {
        escapedRoot = true;
        continue;
      }

      try {
        if (statSync(realCandidate).isFile()) {
          matchedRealSource = realCandidate;
          break;
        }
      } catch {
        // ignore stat errors
      }
    }

    if (matchedRealSource) {
      const relDest = relative(realSrcRoot, matchedRealSource).split(sep).join("/");
      if (!relDest || relDest.startsWith("..") || isAbsolute(relDest)) {
        summary.skipped += 1;
        warnings.push(`Attachment ${att.id}: could not compute safe relative destination; skipped`);
        continue;
      }
      copies.push({
        attachmentId: att.id,
        sourcePath: matchedRealSource,
        relativeDestPath: relDest,
      });
      rewrittenStoragePaths.set(att.id, relDest);
      summary.wouldCopy += 1;
    } else if (escapedRoot) {
      summary.skipped += 1;
      warnings.push(
        `Attachment ${att.id}: source path "${att.storagePath}" escapes attachments directory; skipped`,
      );
    } else {
      summary.missing += 1;
      warnings.push(
        `Attachment ${att.id}: source file "${att.storagePath}" not found under attachments directory`,
      );
    }
  }

  return { copies, rewrittenStoragePaths, summary };
}

export function stageAttachmentCopies(
  plan: AttachmentMigrationPlan,
  targetAttachmentsDir: string,
): string | null {
  if (plan.copies.length === 0) return null;

  const resolvedTarget = resolve(targetAttachmentsDir);
  mkdirSync(dirname(resolvedTarget), { recursive: true });
  const stagingDir = `${resolvedTarget}.migrating-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  mkdirSync(stagingDir, { recursive: true });

  const copiedRelPaths = new Set<string>();
  try {
    for (const item of plan.copies) {
      if (copiedRelPaths.has(item.relativeDestPath)) continue;
      const destPath = join(stagingDir, ...item.relativeDestPath.split("/"));
      if (!isWithinDir(stagingDir, destPath)) {
        throw new Error(`Unsafe attachment destination path: ${item.relativeDestPath}`);
      }
      mkdirSync(dirname(destPath), { recursive: true });
      copyFileSync(item.sourcePath, destPath);
      copiedRelPaths.add(item.relativeDestPath);
    }
    return stagingDir;
  } catch (err) {
    cleanupStagedAttachments(stagingDir);
    throw err;
  }
}

function mergeDirContents(srcDir: string, destDir: string): void {
  mkdirSync(destDir, { recursive: true });
  for (const entry of readdirSync(srcDir, { withFileTypes: true })) {
    const srcPath = join(srcDir, entry.name);
    const destPath = join(destDir, entry.name);
    if (entry.isDirectory()) {
      mergeDirContents(srcPath, destPath);
    } else if (!existsSync(destPath)) {
      renameSync(srcPath, destPath);
    }
  }
}

export function publishStagedAttachments(
  stagingDir: string | null,
  targetAttachmentsDir: string,
): void {
  if (!stagingDir) return;
  const resolvedTarget = resolve(targetAttachmentsDir);
  if (!existsSync(resolvedTarget)) {
    mkdirSync(dirname(resolvedTarget), { recursive: true });
    renameSync(stagingDir, resolvedTarget);
    return;
  }
  try {
    mergeDirContents(stagingDir, resolvedTarget);
  } finally {
    cleanupStagedAttachments(stagingDir);
  }
}

export function cleanupStagedAttachments(stagingDir: string | null): void {
  if (!stagingDir) return;
  try {
    rmSync(stagingDir, { recursive: true, force: true });
  } catch {
    // ignore cleanup failure
  }
}
