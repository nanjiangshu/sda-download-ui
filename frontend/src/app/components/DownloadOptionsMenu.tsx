"use client";

import { useMemo, useState } from "react";
import type { DatasetFile } from "@/app/actions/datasets";
import DropdownButton from "@/app/components/DropdownButton";
import { NoticeModal } from "./NoticeModal";
import {
  requestTarSelectionUrl,
  startBrowserDownload,
} from "./tarSelectionDownload";
import {
  canExportChecksums,
  createChecksumFileContent,
  downloadTextFile,
} from "@/app/actions/checksums";
import { useFileSystemAccessSupported } from "@/app/components/FileSystemAccessBatchDownloadActions";
import { useFSABatchDownload } from "./FileSystemAccessBatchDownloadContext";

const MISSING_KEY_REASON =
  "Upload your Crypt4GH public key on the profile page to enable file downloads.";

export function DownloadOptionsMenu({
  files,
  selectedFileIds,
  datasetId,
  canDownload = true,
}: {
  files: DatasetFile[];
  selectedFileIds: Set<string>;
  datasetId: string;
  canDownload?: boolean;
}) {
  const [notice, setNotice] = useState<{ message: string } | null>(null);
  const [preparingTar, setPreparingTar] = useState(false);

  const selectedFiles = useMemo(
    () => files.filter((file) => selectedFileIds.has(file.fileId)),
    [files, selectedFileIds],
  );

  const supportsFileSystemAccess = useFileSystemAccessSupported();
  const fsaDownload = useFSABatchDownload();
  const currentDownload =
    "currentDownload" in fsaDownload ? fsaDownload.currentDownload : null;

  const selectedCount = selectedFiles.length;

  const downloadItem = supportsFileSystemAccess
    ? {
        label: "Download selected files to folder",
        onClick:
          "startDownload" in fsaDownload
            ? () => {
                fsaDownload.startDownload(selectedFiles);
              }
            : () => {},
        disabled: !canDownload || selectedCount === 0 || !!currentDownload,
        disabledReason: !canDownload ? MISSING_KEY_REASON : undefined,
      }
    : {
        label: preparingTar
          ? "Preparing TAR download…"
          : "Download selected as TAR",
        onClick: () =>
          startTarDownload(
            datasetId,
            selectedFiles.map((f) => f.fileId),
          ),
        disabled: !canDownload || selectedCount === 0 || preparingTar,
        disabledReason: !canDownload ? MISSING_KEY_REASON : undefined,
      };

  function handleChecksumExport(checksumType: string) {
    try {
      const content = createChecksumFileContent(selectedFiles, checksumType);
      downloadTextFile(content, `${datasetId}-selected-files.${checksumType}`);
    } catch (error) {
      setNotice({
        message:
          error instanceof Error
            ? error.message
            : "Could not export checksums.",
      });
    }
  }

  // The selection is POSTed once in exchange for a short signed download URL,
  // so it can be arbitrarily large; the download itself stays a native GET.
  async function startTarDownload(datasetId: string, fileIds: string[]) {
    setPreparingTar(true);
    try {
      const url = await requestTarSelectionUrl(datasetId, fileIds);
      startBrowserDownload(url);
    } catch (error) {
      setNotice({
        message:
          error instanceof Error
            ? error.message
            : "Could not prepare the TAR download.",
      });
    } finally {
      setPreparingTar(false);
    }
  }

  return (
    <>
      <DropdownButton
        label="Download options"
        items={[
          downloadItem,
          {
            label: "Download SHA256 checksums",
            onClick: () => handleChecksumExport("sha256"),
            disabled: !canExportChecksums(selectedFiles, "sha256"),
          },
          {
            label: "Download md5 checksums",
            onClick: () => handleChecksumExport("md5"),
            disabled: !canExportChecksums(selectedFiles, "md5"),
          },
        ]}
      />
      <NoticeModal notice={notice} />
    </>
  );
}
