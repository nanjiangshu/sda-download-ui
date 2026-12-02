// We currently cap the maximum number of files that can be requested in one TAR to
// keep the request line limit <8KB and to avoid DoS risks. This can be relaxed in the
// future if we implement a more robust request format (e.g. POST with JSON body).
export const MAX_TAR_SELECTION = 200;

// Folder (File System Access) downloads commit streamed bytes to disk in segments so
// that an interrupted download can be resumed without re-fetching everything. A
// segment is flushed (closed and made durable) when EITHER limit below is reached,
// so on a slow or flaky link at most ~FS_DOWNLOAD_FLUSH_INTERVAL_MS of transfer is
// lost, and on a fast link at most FS_DOWNLOAD_FLUSH_MAX_BYTES. Tune these here.
export const FS_DOWNLOAD_FLUSH_INTERVAL_MS = 10_000; // 10 s
export const FS_DOWNLOAD_FLUSH_MAX_BYTES = 512 * 1024 * 1024; // 512 MiB
// Never flush a segment smaller than this on the time rule, so that a trickling
// connection does not leave thousands of tiny segment files behind. Unflushed bytes
// below this are cheap to re-download.
export const FS_DOWNLOAD_FLUSH_MIN_BYTES = 1024 * 1024; // 1 MiB
