// Segment files for folder (File System Access) downloads.
//
// Bytes written through a FileSystemWritableFileStream only reach the real file on
// close(), and reopening a file with keepExistingData: true copies the whole file
// into a swap file first (see NBISweden/sda-download-ui#193). Flushing by
// close-and-reopen therefore costs O(file size) per flush, which rules out frequent,
// time-based flushes on large files.
//
// Instead, a download is persisted as:
//   <file>                         base: bytes [0, baseSize), may be empty
//   .<file>.sda-part-<offset>      segment: bytes [offset, offset + size)
//   .<file>.sda-part-<offset2>     next segment, offset2 = offset + size, ...
// Each segment is written once and closed once, so a flush only costs the size of
// that segment. When the download finishes, segments are appended to the base file
// in one pass and removed. The segment chain is rediscovered from the file sizes on
// resume, so no extra metadata is needed.

export type DownloadSegment = {
  name: string;
  startOffset: number;
  size: number;
};

const SEGMENT_INFIX = ".sda-part-";

// Keep segment names well below the common 255 character file name limit.
const MAX_SEGMENT_BASE_NAME_LENGTH = 200;

export function getSegmentFileName(
  fileName: string,
  startOffset: number,
): string {
  const baseName =
    fileName.length > MAX_SEGMENT_BASE_NAME_LENGTH
      ? `${fileName.slice(0, 150)}~${fnv1a32(fileName)}`
      : fileName;

  return `.${baseName}${SEGMENT_INFIX}${startOffset}`;
}

// Follow the chain of segments starting at startOffset (normally the size of the base
// file). The chain stops at the first missing or empty segment. An empty segment is
// what is left when the tab died before that segment was closed.
export async function findDownloadSegments(
  directoryHandle: FileSystemDirectoryHandle,
  fileName: string,
  startOffset: number,
): Promise<DownloadSegment[]> {
  const segments: DownloadSegment[] = [];
  let offset = startOffset;

  for (;;) {
    const name = getSegmentFileName(fileName, offset);
    let size: number;

    try {
      const handle = await directoryHandle.getFileHandle(name);
      size = (await handle.getFile()).size;
    } catch {
      break;
    }

    if (size <= 0) break;

    segments.push({ name, startOffset: offset, size });
    offset += size;
  }

  return segments;
}

export function getSegmentsByteLength(segments: DownloadSegment[]): number {
  return segments.reduce((sum, segment) => sum + segment.size, 0);
}

// Best effort: a leftover segment is harmless (it is ignored or overwritten later),
// so failures to remove one must not fail the download.
export async function removeDownloadSegments(
  directoryHandle: FileSystemDirectoryHandle,
  segments: DownloadSegment[],
) {
  for (const segment of segments) {
    try {
      await directoryHandle.removeEntry(segment.name);
    } catch {}
  }
}

// Remove every segment that belongs to fileName, including stale ones that are not part
// of the current chain (for example left behind by an earlier, abandoned download of
// the same file). Used before restarting a file from byte zero so that old segments
// can never be mistaken for new ones. Best effort, like removeDownloadSegments.
export async function removeAllDownloadSegments(
  directoryHandle: FileSystemDirectoryHandle,
  fileName: string,
) {
  const prefix = getSegmentFileName(fileName, 0).slice(0, -1);
  const names: string[] = [];

  try {
    const iterable = directoryHandle as FileSystemDirectoryHandle & {
      keys(): AsyncIterable<string>;
    };

    for await (const name of iterable.keys()) {
      if (name.startsWith(prefix) && /^\d+$/.test(name.slice(prefix.length))) {
        names.push(name);
      }
    }
  } catch {
    return;
  }

  for (const name of names) {
    try {
      await directoryHandle.removeEntry(name);
    } catch {}
  }
}

// Append all segments, in order, to the base file. The base file is only replaced when
// the writable is closed, so an interruption here leaves base and segments intact and
// the download can still be resumed.
export async function appendDownloadSegments(
  fileHandle: FileSystemFileHandle,
  directoryHandle: FileSystemDirectoryHandle,
  baseSize: number,
  segments: DownloadSegment[],
) {
  const writable = await fileHandle.createWritable({
    keepExistingData: baseSize > 0,
  });

  try {
    if (baseSize > 0) {
      await writable.seek(baseSize);
    }

    for (const segment of segments) {
      const segmentHandle = await directoryHandle.getFileHandle(segment.name);
      const segmentFile = await segmentHandle.getFile();

      if (segmentFile.size !== segment.size) {
        throw new Error(
          `Download segment ${segment.name} changed size while assembling.`,
        );
      }

      const reader = segmentFile.stream().getReader();

      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        await writable.write(value);
      }
    }

    await writable.close();
  } catch (error) {
    try {
      await writable.abort(error);
    } catch {}

    throw error;
  }
}

function fnv1a32(value: string): string {
  let hash = 0x811c9dc5;

  for (let i = 0; i < value.length; i++) {
    hash ^= value.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }

  return (hash >>> 0).toString(16).padStart(8, "0");
}
