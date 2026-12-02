"use client";

import {
  useCallback,
  ReactNode,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import {
  cloneDownloadMetadata,
  readDownloadMetadata,
  writeDownloadMetadata,
} from "@/app/components/fileSystemDownloadMetadata";
import {
  downloadFileToDirectory,
  getEstimatedFileSize,
  type SaveMetadata,
} from "@/app/components/fileSystemDownloadFile";
import { FileSystemDownloadProgressModal } from "@/app/components/FileSystemDownloadProgressModal";
import { useActiveDownloadGuard } from "@/app/components/DownloadGuard";
import { NoticeModal } from "./NoticeModal";
import {
  DownloadableFile,
  FSABatchDownloadContext,
  FSADownloadState,
  useFSABatchDownload,
} from "./FileSystemAccessBatchDownloadContext";

export { getEstimatedFileSize };

// Controls the number of active concurrent downloads.
const FILE_SYSTEM_BATCH_CONCURRENCY = 2;

type WindowWithDirectoryPicker = Window & {
  showDirectoryPicker?: unknown;
};

export function useFileSystemAccessBatchDownload() {
  const [selectedFiles, setSelectedFiles] = useState<{
    files: DownloadableFile[];
    estimatedTotalBytes: number;
  } | null>(null);
  const [completedCount, setCompletedCount] = useState(0);
  const [activeCount, setActiveCount] = useState(0);
  const [error, setError] = useState<{ message: string } | null>(null);
  const [activeResumeCount, setActiveResumeCount] = useState(0);
  const [resumedCount, setResumedCount] = useState(0);
  const [skippedCount, setSkippedCount] = useState(0);
  const [restartedCount, setRestartedCount] = useState(0);
  const [downloadedBytes, setDownloadedBytes] = useState(0);
  const [isHidden, setIsHidden] = useState(false);

  const [estimatedDownloadSpeed, updateEstimatedDownloadSpeed] =
    useDownloadSpeedEstimate();

  const abortControllerRef = useRef<AbortController | null>(null);
  const selectedCount = selectedFiles ? selectedFiles.files.length : 0;
  const isDownloading = !!selectedFiles;

  // For progress reporting purposes.

  async function startDownload(files: DownloadableFile[]) {
    if (files.length === 0) return;

    // Check that the browser supports the File System Access API.
    // Here we check for the existence of `showDirectoryPicker` in the window object and ensure it's a function.
    // Checking if `window` contains `showDirectoryPicker` before asserting its type is a workaround to the fact that
    // our current TypeScript version does not include this File System Access API method in its type definitions.
    if (
      !("showDirectoryPicker" in window) ||
      typeof window.showDirectoryPicker !== "function"
    ) {
      setError({
        message: "Folder downloads are not supported in this browser.",
      });
      return;
    }

    setError(null);

    // For progress reporting purposes.
    const estimatedTotalBytes = (files || []).reduce(
      (sum, file) => sum + getEstimatedFileSize(file),
      0,
    );
    setCompletedCount(0);
    setActiveCount(0);
    setSelectedFiles({ files, estimatedTotalBytes });
    setActiveResumeCount(0);
    setResumedCount(0);
    setSkippedCount(0);
    setRestartedCount(0);
    setDownloadedBytes(0);
    setIsHidden(false);

    // An AbortController instance is shared by all active and future downloads in the
    // batch so that calling abort() cancels active fetches and prevents new workers
    // from starting more files.
    const abortController = new AbortController();
    abortControllerRef.current = abortController;

    try {
      const directoryHandle = (await window.showDirectoryPicker({
        mode: "readwrite",
      })) as FileSystemDirectoryHandle;

      const metadata = await readDownloadMetadata(directoryHandle);

      // Metadata writes are serialized to avoid concurrent workers overwriting
      // each other's updates.
      // Note: may create a bottleneck, needs to be checked.
      let metadataWriteQueue: Promise<void> = Promise.resolve();

      const saveMetadata: SaveMetadata = () => {
        const snapshot = cloneDownloadMetadata(metadata);

        metadataWriteQueue = metadataWriteQueue.then(() =>
          writeDownloadMetadata(directoryHandle, snapshot),
        );

        return metadataWriteQueue;
      };

      await runWithConcurrency(
        files,
        FILE_SYSTEM_BATCH_CONCURRENCY,
        abortController.signal,
        async (file) => {
          setActiveCount((count) => count + 1);

          let resumingThisFile = false;
          try {
            const result = await downloadFileToDirectory(
              file,
              directoryHandle,
              abortController.signal,
              metadata,
              saveMetadata,
              {
                onResumeStart: () => {
                  if (resumingThisFile) return;

                  resumingThisFile = true;
                  setActiveResumeCount((count) => count + 1);
                },
                onBytesDownloaded: (bytes) => {
                  updateEstimatedDownloadSpeed(bytes);
                  setDownloadedBytes((current) =>
                    Math.min(current + bytes, estimatedTotalBytes),
                  );
                },
              },
            );

            if (result.resumed) {
              setResumedCount((count) => count + 1);
            }

            if (result.skipped) {
              setSkippedCount((count) => count + 1);
            }

            if (result.restarted) {
              setRestartedCount((count) => count + 1);
            }

            setCompletedCount((count) => count + 1);
          } catch (error) {
            // A later PR could instead collect per-file failures and continue so that we can resume the download.
            abortController.abort();
            throw error;
          } finally {
            if (resumingThisFile) {
              setActiveResumeCount((count) => Math.max(count - 1, 0));
            }
            // Avoid negative counts in case of race condition situations.
            setActiveCount((count) => Math.max(count - 1, 0));
          }
        },
      );
    } catch (error) {
      if ((error as { name?: string }).name === "AbortError") {
        setError({ message: "The download process was cancelled." });
      } else {
        const message =
          error instanceof Error ? error.message : "Download failed.";
        setError({ message });
      }
    } finally {
      setSelectedFiles(null);
      abortControllerRef.current = null;
    }
  }

  function cancelDownload() {
    abortControllerRef.current?.abort();
  }

  // Warn before a reload, a tab close or a navigation stops the running batch. The
  // warning is shown inside the progress modal, which is on screen whenever it applies.
  const downloadWarning = useActiveDownloadGuard(isDownloading, cancelDownload);

  const value: FSADownloadState = isDownloading
    ? {
        error,
        currentDownload: {
          progress: {
            selectedCount,
            completedCount,
            activeCount,
            activeResumeCount,
            resumedCount,
            skippedCount,
            restartedCount,
            downloadedBytes,
            estimatedTotalBytes: selectedFiles.estimatedTotalBytes,
            estimatedDownloadSpeed,
            estimatedProgressPercent:
              selectedFiles.estimatedTotalBytes > 0
                ? Math.min(
                    100,
                    Math.round(
                      (downloadedBytes / selectedFiles.estimatedTotalBytes) *
                        100,
                    ),
                  )
                : 0,
            warning: downloadWarning,
          },
          isHidden,
          setIsHidden,
          cancelDownload,
        },
      }
    : {
        error,
        startDownload,
      };
  return value;
}

export function FileSystemAccessBatchDownloadProvider({
  children,
}: {
  children: ReactNode;
}) {
  const value = useFileSystemAccessBatchDownload();

  return (
    <FSABatchDownloadContext.Provider value={value}>
      {children}
    </FSABatchDownloadContext.Provider>
  );
}

export function FileSystemDownloadOverlays() {
  const fsaDownload = useFSABatchDownload();
  const error = fsaDownload.error;
  const downloadHandle =
    "currentDownload" in fsaDownload ? fsaDownload.currentDownload : null;
  const warning = downloadHandle?.progress.warning;
  return (
    <>
      <NoticeModal notice={error} />

      {(downloadHandle && !downloadHandle.isHidden) || warning ? (
        <FileSystemDownloadProgressModal
          progress={downloadHandle.progress}
          onCancel={downloadHandle.cancelDownload || (() => {})}
          onHide={() => downloadHandle.setIsHidden(true)}
        />
      ) : (
        <></>
      )}
    </>
  );
}

// Start concurrent workers to download files in parallel. All workers share the same AbortSignal
// so that a single failure cancels the entire batch.
async function runWithConcurrency<T>(
  items: T[],
  concurrency: number,
  signal: AbortSignal,
  worker: (item: T, index: number) => Promise<void>,
) {
  let nextIndex = 0;

  const workers = Array.from(
    { length: Math.min(concurrency, items.length) },
    async () => {
      while (!signal.aborted) {
        const index = nextIndex++;

        if (index >= items.length) {
          return;
        }

        await worker(items[index], index);
      }
    },
  );

  await Promise.all(workers);
}

type DownloadSpeedState = {
  lastEstimatedSpeed: number;
  lastEstimateUpdateTime?: number;
  accumulatedBytes: number;
};
type UpdateDownloadSpeedFunc = (bytes: number) => void;

function useDownloadSpeedEstimate(
  minMeasurementTime = 5000,
  historicWeight = 0.5,
): [number, UpdateDownloadSpeedFunc] {
  const [downloadState, setDownloadState] = useState<DownloadSpeedState>({
    lastEstimatedSpeed: 0,
    accumulatedBytes: 0,
  });

  const updateDownloadSpeed = useCallback<UpdateDownloadSpeedFunc>(
    (bytes) => {
      const currentTime = Date.now();

      setDownloadState((prev) => {
        const accumulatedBytes = bytes + prev.accumulatedBytes;
        if (prev.lastEstimateUpdateTime === undefined) {
          // We use the first package to get a start time only. Bytes are ignored.
          return {
            ...prev,
            accumulatedBytes: 0,
            lastEstimateUpdateTime: currentTime,
          };
        }
        const timeDelta = currentTime - prev.lastEstimateUpdateTime;

        return timeDelta >= minMeasurementTime
          ? {
              lastEstimateUpdateTime: currentTime,
              lastEstimatedSpeed:
                prev.lastEstimatedSpeed * historicWeight +
                ((1 - historicWeight) * accumulatedBytes) / timeDelta,
              accumulatedBytes: 0,
            }
          : {
              ...prev,
              accumulatedBytes,
            };
      });
    },
    [setDownloadState, minMeasurementTime, historicWeight],
  );

  return [downloadState.lastEstimatedSpeed, updateDownloadSpeed];
}

function subscribe() {
  return function unsubscribe() {
    // No clean up needed.
  };
}

function getSnapshot() {
  return (
    typeof window !== "undefined" &&
    typeof (window as WindowWithDirectoryPicker).showDirectoryPicker ===
      "function"
  );
}

function getServerSnapshot() {
  return false;
}

export function useFileSystemAccessSupported() {
  return useSyncExternalStore(subscribe, getSnapshot, getServerSnapshot);
}
