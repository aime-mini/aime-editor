import { useEffect, useRef, useState, type MouseEvent } from "react";
import { renderAsync } from "docx-preview";
import { openUrl } from "@tauri-apps/plugin-opener";
import { useT } from "../../i18n";
import { failedTo } from "../../stores/notices";
import { DocumentNote } from "./DocumentView";

/** Links a document may carry that belong in the browser or the mail program. */
const EXTERNAL_LINK = /^(https?|mailto):/i;

/** The widest page plus the margin docx-preview's wrapper keeps around the pages. */
function laidOutWidth(pages: HTMLElement): number {
  const wrapper = pages.querySelector<HTMLElement>(".docx-wrapper");
  if (wrapper === null) return pages.scrollWidth;
  const widest = Math.max(
    0,
    ...[...wrapper.querySelectorAll<HTMLElement>("section.docx")].map((page) => page.offsetWidth),
  );
  const style = getComputedStyle(wrapper);
  return widest + parseFloat(style.paddingLeft) + parseFloat(style.paddingRight);
}

/**
 * A Word document laid out as pages with docx-preview.
 *
 * Embedded HTML (`altChunk`) is left out: it is a web page inside the file, and
 * drawing it in the app's own page would run it with the app's rights.
 */
export default function WordView({ bytes }: { bytes: ArrayBuffer }) {
  const t = useT();
  const body = useRef<HTMLDivElement>(null);
  const styles = useRef<HTMLDivElement>(null);
  const [error, setError] = useState<string | null>(null);
  /** The laid-out pages' width at full size, measured once they are in. */
  const [naturalWidth, setNaturalWidth] = useState(0);
  /** Held in state, not a ref, so the width watcher starts once it exists. */
  const [scroller, setScroller] = useState<HTMLDivElement | null>(null);
  const [viewWidth, setViewWidth] = useState(0);

  useEffect(() => {
    const bodyTarget = body.current;
    const styleTarget = styles.current;
    if (bodyTarget === null || styleTarget === null) return;
    let stale = false;
    // Rendered off-page and swapped in whole: a render that is overtaken never
    // mixes its pages into the one that replaced it.
    const pages = document.createElement("div");
    const pageStyles = document.createElement("div");
    renderAsync(bytes, pages, pageStyles, {
      className: "docx",
      inWrapper: true,
      breakPages: true,
      ignoreLastRenderedPageBreak: true,
      renderAltChunks: false,
      useBase64URL: true,
    }).then(
      () => {
        if (stale) return;
        bodyTarget.replaceChildren(pages);
        styleTarget.replaceChildren(pageStyles);
        // Measured before any zoom applies: a view keyed by its file is drawn once at full size.
        setNaturalWidth(laidOutWidth(pages));
      },
      (reason: unknown) => {
        if (!stale) setError(String(reason));
      },
    );
    return () => {
      stale = true;
    };
  }, [bytes]);

  useEffect(() => {
    if (scroller === null) return;
    const observer = new ResizeObserver((entries) => {
      for (const entry of entries) setViewWidth(entry.contentRect.width);
    });
    observer.observe(scroller);
    return () => {
      observer.disconnect();
    };
  }, [scroller]);

  // A page wider than the view is shrunk to fit it, the way the PDF view opens; never enlarged.
  const zoom = naturalWidth > 0 && viewWidth > 0 ? Math.min(1, viewWidth / naturalWidth) : 1;

  /** A link in the document opens where it belongs instead of replacing the app's page. */
  const followLink = (event: MouseEvent) => {
    const link = (event.target as HTMLElement).closest("a[href]");
    const href = link?.getAttribute("href");
    if (href == null || href.startsWith("#")) return;
    event.preventDefault();
    if (EXTERNAL_LINK.test(href)) openUrl(href).catch(failedTo(t("document.openLink", { url: href })));
  };

  if (error !== null) return <DocumentNote>{t("document.failed", { reason: error })}</DocumentNote>;

  return (
    <div ref={setScroller} className="h-full overflow-auto" onClickCapture={followLink}>
      <div ref={styles} />
      <div ref={body} style={{ zoom }}>
        <DocumentNote>{t("document.loading")}</DocumentNote>
      </div>
    </div>
  );
}
