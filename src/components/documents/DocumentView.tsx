import { lazy, Suspense, useEffect, useState, type ReactNode } from "react";
import { invoke } from "@tauri-apps/api/core";
import { useT } from "../../i18n";
import type { DocumentKind } from "../../lib/fileViews";

/** Each library is loaded only when a file of its kind opens: pdf.js alone outweighs the editor's start-up. */
const PdfView = lazy(() => import("./PdfView"));
const WordView = lazy(() => import("./WordView"));
const SheetView = lazy(() => import("./SheetView"));

type Loaded = { path: string; bytes: ArrayBuffer } | { path: string; error: string };

/** A line of state in the middle of the view: loading, or why the file cannot be shown. */
export function DocumentNote({ children }: { children: ReactNode }) {
  return <div className="flex h-full items-center justify-center p-6 text-center text-muted">{children}</div>;
}

/**
 * A document - a PDF, a Word file, a spreadsheet - shown read-only in its tab.
 * The bytes are read once per opening; the view for the kind renders them.
 */
export function DocumentView({ path, kind }: { path: string; kind: DocumentKind }) {
  const t = useT();
  const [loaded, setLoaded] = useState<Loaded | null>(null);

  useEffect(() => {
    let stale = false;
    invoke<ArrayBuffer>("read_file_bytes", { path }).then(
      (bytes) => {
        if (!stale) setLoaded({ path, bytes });
      },
      (error: unknown) => {
        if (!stale) setLoaded({ path, error: String(error) });
      },
    );
    return () => {
      stale = true;
    };
  }, [path]);

  if (loaded?.path !== path) return <DocumentNote>{t("document.loading")}</DocumentNote>;
  if ("error" in loaded) return <DocumentNote>{t("document.failed", { reason: loaded.error })}</DocumentNote>;
  return (
    <Suspense fallback={<DocumentNote>{t("document.loading")}</DocumentNote>}>
      {kind === "pdf" && <PdfView bytes={loaded.bytes} />}
      {kind === "word" && <WordView bytes={loaded.bytes} />}
      {kind === "sheet" && <SheetView bytes={loaded.bytes} />}
    </Suspense>
  );
}
