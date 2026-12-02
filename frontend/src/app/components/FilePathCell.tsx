import { Fragment } from "react";
import { ClipboardValue } from "./ClipboardValue";
import InfoTooltip from "./InfoTooltip";
import { splitPathForWrapping, stripPathPrefix } from "../lib/filePaths";

type FilePathCellProps = {
  /** The full file path, used for copying and the tooltip. */
  filePath: string;
  /** Shared leading directory to hide from the visible text ("" for none). */
  hiddenPrefix?: string;
  /** Show the whole (remaining) path, wrapping at "/", instead of truncating. */
  expanded?: boolean;
};

/**
 * Path cell of the dataset files table. The copy button and the tooltip
 * always use the full path, even when the visible text is shortened.
 */
export function FilePathCell({
  filePath,
  hiddenPrefix = "",
  expanded = false,
}: FilePathCellProps) {
  const displayPath = stripPathPrefix(filePath, hiddenPrefix);
  const isShortened = displayPath !== filePath;

  return (
    <ClipboardValue
      value={filePath}
      ariaLabel={`Copy ${filePath} to clipboard`}
    >
      <InfoTooltip content={filePath} monospace>
        <span
          className={expanded ? "file-path-wrap" : "clipboard-value-truncate"}
          tabIndex={0}
        >
          {isShortened && (
            <span className="visually-hidden">{hiddenPrefix}</span>
          )}
          {expanded
            ? splitPathForWrapping(displayPath).map((segment, index) => (
                <Fragment key={index}>
                  {segment}
                  <wbr />
                </Fragment>
              ))
            : displayPath}
        </span>
      </InfoTooltip>
    </ClipboardValue>
  );
}
