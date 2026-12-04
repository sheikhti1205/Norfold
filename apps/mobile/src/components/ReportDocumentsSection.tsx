import { useState } from "react";
import type { Attachment } from "@norfold/shared";
import { Button } from "./Button";
import { announce } from "./LiveRegion";
import {
  downloadReportDocument,
  formatReportDocumentSize,
  isReportDocumentAttachment,
  openReportDocument,
  reportDocumentKindLabel,
  reportDocumentUserMessage,
} from "../services/reportDocuments";

/**
 * Documents attached to a published report: bounded PDF / plain text files.
 *
 * They are deliberately separate from the photo gallery — a document never
 * enters the hero carousel or the lightbox. Each row resolves a short-lived
 * signed URL at click time (no public URL is stored or shown), then either
 * opens the file or offers a save. A failure is announced once and shown on the
 * row that caused it.
 */
export function ReportDocumentsSection({
  attachments,
  title = "Documents",
}: {
  attachments: readonly Attachment[];
  title?: string;
}) {
  const documents = attachments.filter(isReportDocumentAttachment);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [errorId, setErrorId] = useState<string | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  if (documents.length === 0) return null;

  async function run(
    document: Attachment,
    action: "open" | "download",
  ): Promise<void> {
    if (busyId) return;
    setBusyId(document.id);
    setErrorId(null);
    setErrorMessage(null);
    try {
      if (action === "open") {
        await openReportDocument(document);
      } else {
        await downloadReportDocument(document);
      }
    } catch (err) {
      const message = reportDocumentUserMessage(err);
      setErrorId(document.id);
      setErrorMessage(message);
      announce(message);
    } finally {
      setBusyId(null);
    }
  }

  return (
    <section className="flex flex-col gap-2" aria-labelledby="report-documents-title">
      <h2 id="report-documents-title" className="text-sm font-medium text-on-surface-variant">
        {title}
      </h2>
      <ul className="flex flex-col gap-2" role="list" aria-label={title}>
        {documents.map((document) => {
          const busy = busyId === document.id;
          const error = errorId === document.id ? errorMessage : null;
          return (
            <li
              key={document.id}
              className="flex flex-col gap-2 rounded-m3-sm border border-outline-variant px-3 py-2"
            >
              <div className="flex items-center justify-between gap-3">
                <div className="flex min-w-0 items-center gap-2">
                  <span className="shrink-0 rounded-full bg-surface-container px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wide text-on-surface-variant">
                    {reportDocumentKindLabel(document.mimeType)}
                  </span>
                  <div className="min-w-0">
                    <p className="truncate text-sm">{document.fileName}</p>
                    <p className="text-xs text-on-surface-variant">
                      {formatReportDocumentSize(document.fileSize)}
                    </p>
                  </div>
                </div>
                <div className="flex shrink-0 items-center gap-1">
                  <Button
                    type="button"
                    variant="outline"
                    size="md"
                    loading={busy}
                    disabled={busy}
                    onClick={() => void run(document, "open")}
                  >
                    Open
                  </Button>
                  <Button
                    type="button"
                    variant="text"
                    size="md"
                    disabled={busy}
                    onClick={() => void run(document, "download")}
                  >
                    Download
                  </Button>
                </div>
              </div>
              {error && (
                <p className="text-xs text-error" role="alert">
                  {error}
                </p>
              )}
            </li>
          );
        })}
      </ul>
    </section>
  );
}
