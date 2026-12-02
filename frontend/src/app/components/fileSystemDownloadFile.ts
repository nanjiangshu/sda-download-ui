// Download a single dataset file into a folder chosen with the File System Access API,
// resuming a previous partial download when it is safe to do so.
//
// Persistence model (see fileSystemDownloadSegments.ts and docs/dataset_download.md):
// a fresh download streams straight into the target file. When the flush policy
// (fileSystemDownloadFlush.ts) decides to persist, the current writable is closed,
// which commits its bytes, and the next bytes go to a new segment file. Segments are
// appended to the target file once the whole file has been received. A flush thus
// costs only the size of the last segment instead of a copy of the whole file.

import type { DatasetFile } from "@/app/actions/datasets";
import {
  type DownloadFileStatus,
  type DownloadMetadata,
} from "@/app/components/fileSystemDownloadMetadata";
import {
  DEFAULT_DOWNLOAD_FLUSH_POLICY,
  getDownloadFlushDelay,
  shouldFlushDownloadSegment,
  type DownloadFlushPolicy,
  type DownloadFlushState,
} from "@/app/components/fileSystemDownloadFlush";
import {
  appendDownloadSegments,
  findDownloadSegments,
  getSegmentFileName,
  getSegmentsByteLength,
  removeAllDownloadSegments,
  removeDownloadSegments,
  type DownloadSegment,
} from "@/app/components/fileSystemDownloadSegments";
import type { DownloadableFile } from "./FileSystemAccessBatchDownloadContext";

export type SaveMetadata = () => Promise<void>;

// For status reporting.
export type DownloadFileResult = {
  resumed: boolean;
  skipped: boolean;
  restarted: boolean;
};

export type DownloadFileCallbacks = {
  onResumeStart?: () => void;
  onBytesDownloaded?: (bytes: number) => void;
};

const FLUSH_TIMER_EXPIRED = Symbol("flush-timer-expired");

// Download one dataset file and write it into the selected folder. This reuses the
// existing single-file proxy endpoint: /api/files/:fileId?name=:filePath.
export async function downloadFileToDirectory(
  file: DownloadableFile,
  rootDirectoryHandle: FileSystemDirectoryHandle,
  signal: AbortSignal,
  metadata: DownloadMetadata,
  saveMetadata: SaveMetadata,
  callbacks: DownloadFileCallbacks = {},
  flushPolicy: DownloadFlushPolicy = DEFAULT_DOWNLOAD_FLUSH_POLICY,
): Promise<DownloadFileResult> {
  const url =
    `/api/files/${encodeURIComponent(file.fileId)}` +
    `?name=${encodeURIComponent(file.filePath)}`;

  const { directoryHandle, fileName, fileHandle } =
    await getFileHandleForDatasetPath(rootDirectoryHandle, file.filePath);

  // Read the existing file size to determine if we can resume a partial download or if we need to restart from scratch.
  const existingFile = await fileHandle.getFile();
  let baseSize = existingFile.size;

  // Check if metadata matches the existing file so to avoid any upstream mismatch.
  const existingMetadata = metadata.files[file.fileId];
  const matchingMetadata =
    existingMetadata?.filePath === file.filePath ? existingMetadata : undefined;
  const expectedTotalBytes =
    typeof matchingMetadata?.totalBytes === "number"
      ? matchingMetadata.totalBytes
      : undefined;

  // Skip the download if the existing file is already complete and matches the expected size.
  if (
    matchingMetadata?.status === "complete" &&
    expectedTotalBytes !== undefined &&
    baseSize === expectedTotalBytes
  ) {
    callbacks.onBytesDownloaded?.(getEstimatedFileSize(file));

    return {
      resumed: false,
      skipped: true,
      restarted: false,
    };
  }

  // Bytes flushed after the base file live in segment files.
  let segments: DownloadSegment[] = [];

  if (expectedTotalBytes !== undefined && baseSize === expectedTotalBytes) {
    // The segments were already appended, but the run stopped before they were
    // removed and the file was marked complete. Only clean up.
    await removeAllDownloadSegments(directoryHandle, fileName);
  } else if (matchingMetadata) {
    segments = await findDownloadSegments(directoryHandle, fileName, baseSize);
  }

  const existingSize = baseSize + getSegmentsByteLength(segments);

  // The run stopped after all bytes were received but before the segments were
  // appended. Finish locally, nothing needs to be fetched.
  if (
    segments.length > 0 &&
    matchingMetadata?.etag &&
    existingSize === expectedTotalBytes
  ) {
    await appendDownloadSegments(
      fileHandle,
      directoryHandle,
      baseSize,
      segments,
    );

    const assembledFile = await fileHandle.getFile();
    if (assembledFile.size !== expectedTotalBytes) {
      throw new Error(
        `Downloaded size mismatch for ${file.filePath}: expected ${expectedTotalBytes}, got ${assembledFile.size}.`,
      );
    }

    await removeDownloadSegments(directoryHandle, segments);
    updateDownloadFileMetadata(metadata, file, {
      etag: matchingMetadata.etag,
      totalBytes: expectedTotalBytes,
      status: "complete",
    });
    await saveMetadata();

    callbacks.onBytesDownloaded?.(getEstimatedFileSize(file));

    return {
      resumed: true,
      skipped: false,
      restarted: false,
    };
  }

  // Detect if local files are unsafe to resume.
  if (expectedTotalBytes !== undefined && existingSize > expectedTotalBytes) {
    throw new Error(
      `Existing local file is larger than expected for ${file.filePath}. Delete or move the local file before retrying.`,
    );
  }

  // A local file exists but we have no trustworthy record of it (no metadata entry, wrong path, or missing etag).
  // Rather than silently overwrite it, stop and let the user decide.
  if (existingSize > 0 && !matchingMetadata?.etag) {
    throw new Error(
      `The file ${file.filePath} already exists in the chosen folder, but this app has no record of downloading it. To avoid overwriting a file you may want to keep, please move or delete the local copy of ${file.filePath} and start the download again.`,
    );
  }

  // Append resume headers if all looks ok this far. The server will respond with 206 Partial Content
  // if the resume is valid, or 416 Range Not Satisfiable if not.
  const headers = new Headers();
  let attemptedResume = false;

  if (existingSize > 0 && matchingMetadata?.etag) {
    headers.set("Range", `bytes=${existingSize}-`);
    headers.set("If-Range", matchingMetadata.etag);
    attemptedResume = true;
  }

  let response = await fetch(url, {
    credentials: "same-origin",
    headers,
    signal,
  });

  // If the server returns 416 (Range Not Satisfiable) but the local file size matches the expected totalBytes,
  if (
    response.status === 416 &&
    matchingMetadata &&
    typeof matchingMetadata.totalBytes === "number" &&
    existingSize === matchingMetadata.totalBytes
  ) {
    updateDownloadFileMetadata(metadata, file, {
      etag: matchingMetadata.etag,
      totalBytes: matchingMetadata.totalBytes,
      status: "complete",
    });

    await saveMetadata();

    callbacks.onBytesDownloaded?.(getEstimatedFileSize(file));

    return {
      resumed: false,
      skipped: true,
      restarted: false,
    };
  }

  let restarted = false;

  // If the local partial file is inconsistent with the server's/backend's view, restart
  // from byte zero.
  if (response.status === 416) {
    restarted = attemptedResume;
    response = await fetch(url, {
      credentials: "same-origin",
      signal,
    });

    attemptedResume = false;
  }

  if (!response.ok) {
    let message = `Failed to download ${file.filePath}: ${response.status}`;

    try {
      const body = await response.json();

      if (typeof body?.error === "string") {
        message = body.error;
      }
    } catch {}

    throw new Error(message);
  }

  // The individual-file endpoint should return application/octet-stream for successful
  // file downloads, so reject anything else. This helps avoid cases where e.g. the session has
  // expired and the server returns an HTML login page instead of the file.
  const contentType = response.headers.get("content-type") || "";

  if (!contentType.includes("application/octet-stream")) {
    throw new Error(
      `Unexpected response while downloading ${file.filePath}. Your session may have expired.`,
    );
  }

  if (!response.body) {
    throw new Error(`No response body for ${file.filePath}.`);
  }

  // Decide whether to resume or restart the download based on the response status and existing metadata.

  const responseEtag = response.headers.get("etag");

  // Do not reuse old eTag if the server returned 200 OK, as it indicates that the content has changed and the download should be restarted from scratch.
  const etag =
    response.status === 206
      ? responseEtag || matchingMetadata?.etag
      : responseEtag || undefined;

  let writeOffset = 0;
  let totalBytes: number;
  let resumed = false;

  const saveFileMetadata = async (status: DownloadFileStatus) => {
    updateDownloadFileMetadata(metadata, file, {
      etag: etag || undefined,
      totalBytes,
      status,
    });

    await saveMetadata();
  };

  if (response.status === 206) {
    const contentRange = response.headers.get("content-range");
    const parsedContentRange = parseContentRange(contentRange);

    if (!parsedContentRange) {
      throw new Error(
        `Could not resume ${file.filePath}: missing or invalid Content-Range header.`,
      );
    }

    if (parsedContentRange.start !== existingSize) {
      throw new Error(
        `Could not resume ${file.filePath}: resume offset mismatch.`,
      );
    }

    writeOffset = existingSize;
    totalBytes = parsedContentRange.total;
    resumed = existingSize > 0;

    const estimatedFileSize = getEstimatedFileSize(file);
    if (writeOffset > 0) {
      callbacks.onBytesDownloaded?.(Math.min(writeOffset, estimatedFileSize));
    }

    if (resumed) {
      callbacks.onResumeStart?.();
    }
  } else if (response.status === 200) {
    totalBytes = parseContentLength(response, file.filePath);

    // If attemptedResume was true and the server returned 200, the stored ETag
    // did not match anymore. This covers changed content and changed c4gh public key.
    // We intentionally restart from byte zero instead of appending.
    if (attemptedResume) {
      restarted = true;
      writeOffset = 0;
    }
  } else {
    throw new Error(
      `Unexpected download response for ${file.filePath}: ${response.status}`,
    );
  }

  if (writeOffset === 0) {
    // Starting from byte zero: the target file is truncated when its first segment is
    // committed, and segments of an earlier attempt must never be appended to it.
    if (existingSize > 0 || matchingMetadata) {
      await removeAllDownloadSegments(directoryHandle, fileName);
    }
    segments = [];
    baseSize = 0;
  } else {
    // Update local metadata file before resuming the download. This ensures that if the download is interrupted,
    // we can resume it later. The status is set to "partial" until the download completes successfully.
    await saveFileMetadata("partial");
  }

  let partialMetadataSaved = writeOffset > 0;
  // A download from byte zero writes its first segment straight into the target file,
  // so a file that completes before the first flush needs no extra copy. All later
  // bytes go to segment files.
  let writeToTargetFile = writeOffset === 0;
  let writable: FileSystemWritableFileStream | null = null;
  let segmentStartOffset = writeOffset;
  let segmentStartTime = Date.now();
  let nextWriteOffset = writeOffset;

  const getFlushState = (): DownloadFlushState => ({
    bytesSinceFlush: nextWriteOffset - segmentStartOffset,
    msSinceFlush: Date.now() - segmentStartTime,
    writtenBytes: nextWriteOffset,
    totalBytes,
  });

  async function openSegment(): Promise<FileSystemWritableFileStream> {
    segmentStartOffset = nextWriteOffset;
    segmentStartTime = Date.now();

    if (writeToTargetFile) {
      // keepExistingData: false truncates the target file once this is closed. This is
      // intentional for fresh downloads and stale resumes.
      writable = await fileHandle.createWritable({ keepExistingData: false });
    } else {
      const segmentHandle = await directoryHandle.getFileHandle(
        getSegmentFileName(fileName, segmentStartOffset),
        { create: true },
      );
      writable = await segmentHandle.createWritable({
        keepExistingData: false,
      });
    }

    return writable;
  }

  // Close the open segment, which commits its bytes to disk, and record it.
  async function commitSegment() {
    const current = writable;
    if (!current) return;

    writable = null;

    try {
      await current.close();
    } catch (error) {
      try {
        await current.abort(error);
      } catch {}
      throw error;
    }

    if (writeToTargetFile) {
      baseSize = nextWriteOffset;
      writeToTargetFile = false;
    } else {
      segments.push({
        name: getSegmentFileName(fileName, segmentStartOffset),
        startOffset: segmentStartOffset,
        size: nextWriteOffset - segmentStartOffset,
      });
    }
  }

  // Persist progress so far: commit the segment, then make sure the metadata records
  // the partial file (after the commit, so that a crash in between leaves a file the
  // old metadata does not vouch for, which is never resumed blindly).
  async function flushSegment() {
    await commitSegment();

    if (!partialMetadataSaved) {
      await saveFileMetadata("partial");
      partialMetadataSaved = true;
    }
  }

  const reader = response.body.getReader();

  try {
    let pendingRead = reader.read();

    for (;;) {
      // While waiting for data, wake up when the time rule says the buffered bytes
      // should be flushed, so that a stalled connection does not hold them hostage.
      const delay = getDownloadFlushDelay(getFlushState(), flushPolicy);
      const result =
        delay === null
          ? await pendingRead
          : await raceWithTimer(pendingRead, delay);

      if (result === FLUSH_TIMER_EXPIRED) {
        if (shouldFlushDownloadSegment(getFlushState(), flushPolicy)) {
          await flushSegment();
        }
        continue;
      }

      const { done, value } = result;

      if (done) break;

      if (!value || value.byteLength === 0) {
        pendingRead = reader.read();
        continue;
      }

      const remainingBytes = totalBytes - nextWriteOffset;

      if (remainingBytes <= 0) {
        await reader.cancel();
        break;
      }

      // Avoid writing beyond the advertised total size.
      const chunk =
        value.byteLength > remainingBytes
          ? value.subarray(0, remainingBytes)
          : value;

      const target = writable ?? (await openSegment());
      await target.write(chunk);

      nextWriteOffset += chunk.byteLength;
      callbacks.onBytesDownloaded?.(chunk.byteLength);

      if (shouldFlushDownloadSegment(getFlushState(), flushPolicy)) {
        await flushSegment();
      }

      pendingRead = reader.read();
    }

    // An empty file still has to truncate whatever the target file held before.
    if (!writable && writeToTargetFile) {
      await openSegment();
    }

    await commitSegment();
  } catch (error) {
    try {
      await reader.cancel();
    } catch {}

    // Whatever the reason (user cancel, network failure, ...), the bytes written so far
    // are a valid prefix of the file: keep them so that the download can be resumed.
    try {
      await flushSegment();
    } catch {}

    throw error;
  }

  if (nextWriteOffset !== totalBytes) {
    if (!partialMetadataSaved) {
      await saveFileMetadata("partial");
    }

    throw new Error(
      `Downloaded size mismatch for ${file.filePath}: expected ${totalBytes}, got ${nextWriteOffset}.`,
    );
  }

  if (segments.length > 0) {
    await appendDownloadSegments(
      fileHandle,
      directoryHandle,
      baseSize,
      segments,
    );
  }

  // Check the final file size and update local metadata.
  const finalFile = await fileHandle.getFile();

  if (finalFile.size !== totalBytes) {
    await saveFileMetadata("partial");

    throw new Error(
      `Downloaded size mismatch for ${file.filePath}: expected ${totalBytes}, got ${finalFile.size}.`,
    );
  }

  await removeDownloadSegments(directoryHandle, segments);
  await saveFileMetadata("complete");

  return {
    resumed,
    skipped: false,
    restarted,
  };
}

function raceWithTimer<T>(
  promise: Promise<T>,
  ms: number,
): Promise<T | typeof FLUSH_TIMER_EXPIRED> {
  let timer: ReturnType<typeof setTimeout> | undefined;

  const timeout = new Promise<typeof FLUSH_TIMER_EXPIRED>((resolve) => {
    timer = setTimeout(() => resolve(FLUSH_TIMER_EXPIRED), ms);
  });

  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

// Resolve a dataset file path to a File System Access file handle.
// filePath = "folder/subfolder/sample.cram.c4gh" becomes:
// <chosen-folder>/folder/subfolder/sample.cram.c4gh
async function getFileHandleForDatasetPath(
  rootDirectoryHandle: FileSystemDirectoryHandle,
  filePath: string,
): Promise<{
  directoryHandle: FileSystemDirectoryHandle;
  fileName: string;
  fileHandle: FileSystemFileHandle;
}> {
  const pathParts = filePath
    .split(/[\\/]+/)
    .map((part) => part.trim())
    .filter(Boolean)
    .filter((part) => part !== "." && part !== "..")
    .map(sanitizePathSegment);

  const fileName = pathParts.pop() || "download.c4gh";

  let directoryHandle = rootDirectoryHandle;

  for (const directoryName of pathParts) {
    directoryHandle = await directoryHandle.getDirectoryHandle(directoryName, {
      create: true,
    });
  }

  const fileHandle = await directoryHandle.getFileHandle(fileName, {
    create: true,
  });

  return { directoryHandle, fileName, fileHandle };
}

function parseContentLength(response: Response, filePath: string): number {
  const value = response.headers.get("content-length");
  const contentLength = value ? Number(value) : NaN;

  if (!Number.isFinite(contentLength) || contentLength < 0) {
    throw new Error(`Missing or invalid Content-Length for ${filePath}.`);
  }

  return contentLength;
}

function parseContentRange(
  value: string | null,
): { start: number; end: number; total: number } | null {
  if (!value) return null;

  const match = value.match(/^bytes (\d+)-(\d+)\/(\d+)$/);

  if (!match) return null;

  return {
    start: Number(match[1]),
    end: Number(match[2]),
    total: Number(match[3]),
  };
}

function sanitizePathSegment(segment: string): string {
  const sanitized = segment
    .replace(/[<>:"|?*\x00-\x1F]/g, "_")
    .replace(/^\.+$/, "_")
    .slice(0, 255);

  return sanitized || "_";
}

function updateDownloadFileMetadata(
  metadata: DownloadMetadata,
  file: Pick<DatasetFile, "fileId" | "filePath">,
  data: {
    etag?: string;
    totalBytes: number;
    status: DownloadFileStatus;
  },
) {
  metadata.files[file.fileId] = {
    fileId: file.fileId,
    filePath: file.filePath,
    etag: data.etag,
    totalBytes: data.totalBytes,
    status: data.status,
    updatedAt: Date.now(),
  };
}

export function getEstimatedFileSize(file: DownloadableFile): number {
  const fileHeaderSize = 140; // From API documentation the header should be 120 to 140 bytes.
  return typeof file.size === "number" && Number.isFinite(file.size)
    ? file.size + fileHeaderSize
    : 0;
}
