// Pure flush-decision logic for folder (File System Access) downloads. Kept free of
// browser APIs so that it can be unit tested and tuned in isolation.

import {
  FS_DOWNLOAD_FLUSH_INTERVAL_MS,
  FS_DOWNLOAD_FLUSH_MAX_BYTES,
  FS_DOWNLOAD_FLUSH_MIN_BYTES,
} from "@/app/lib/constants";

export type DownloadFlushPolicy = {
  // Flush when this much time has passed since the last flush (or segment start).
  intervalMs: number;
  // Flush when this many bytes have been written since the last flush.
  maxBytes: number;
  // Never flush fewer bytes than this on the time rule.
  minBytes: number;
};

export const DEFAULT_DOWNLOAD_FLUSH_POLICY: DownloadFlushPolicy = {
  intervalMs: FS_DOWNLOAD_FLUSH_INTERVAL_MS,
  maxBytes: FS_DOWNLOAD_FLUSH_MAX_BYTES,
  minBytes: FS_DOWNLOAD_FLUSH_MIN_BYTES,
};

export type DownloadFlushState = {
  // Bytes written to the current, not yet flushed, segment.
  bytesSinceFlush: number;
  // Milliseconds since the last flush (or since writing started).
  msSinceFlush: number;
  // Absolute offset of the next byte to write (flushed or not).
  writtenBytes: number;
  // Expected final file size.
  totalBytes: number;
};

// Decide whether the current segment should be flushed now.
export function shouldFlushDownloadSegment(
  state: DownloadFlushState,
  policy: DownloadFlushPolicy = DEFAULT_DOWNLOAD_FLUSH_POLICY,
): boolean {
  if (state.bytesSinceFlush <= 0) return false;

  // The file is complete: the final close commits it, so a flush here would only add
  // a needless segment and close.
  if (state.writtenBytes >= state.totalBytes) return false;

  if (state.bytesSinceFlush >= policy.maxBytes) return true;

  return (
    state.msSinceFlush >= policy.intervalMs &&
    state.bytesSinceFlush >= policy.minBytes
  );
}

// How long to wait (ms) before the time rule triggers a flush if no new data arrives,
// or null when only new data can change the decision. This lets buffered bytes be
// flushed while a connection is stalled, which is the typical failure on bad networks.
export function getDownloadFlushDelay(
  state: DownloadFlushState,
  policy: DownloadFlushPolicy = DEFAULT_DOWNLOAD_FLUSH_POLICY,
): number | null {
  if (
    state.bytesSinceFlush < Math.max(policy.minBytes, 1) ||
    state.writtenBytes >= state.totalBytes
  ) {
    return null;
  }

  return Math.max(0, policy.intervalMs - state.msSinceFlush);
}
