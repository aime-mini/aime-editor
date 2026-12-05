import { useEffect, useRef, useState } from "react";
import { Maximize2, ZoomIn, ZoomOut } from "lucide-react";
import { getDocument, GlobalWorkerOptions, type PDFDocumentProxy, type PDFPageProxy } from "pdfjs-dist";
import workerUrl from "pdfjs-dist/build/pdf.worker.min.mjs?url";
import { useT } from "../../i18n";
import { loggedAs } from "../../stores/notices";
import { DocumentNote } from "./DocumentView";

GlobalWorkerOptions.workerSrc = workerUrl;

/** Zoom is relative to the page fitting the view's width. */
const ZOOM_STEP = 1.25;
const MIN_ZOOM = 0.25;
const MAX_ZOOM = 5;
/** Room around each page, in CSS pixels, so a fitted page is not flush with the edges. */
const PAGE_GUTTER_PX = 32;
/** Pages this far outside the view are drawn ahead, so scrolling does not show them blank. */
const DRAW_AHEAD = "800px";

/**
 * A PDF drawn page by page with pdf.js. A page is drawn only once it comes near
 * the view: a five-hundred-page manual opens as fast as a one-page letter.
 */
export default function PdfView({ bytes }: { bytes: ArrayBuffer }) {
  const t = useT();
  const [pdf, setPdf] = useState<PDFDocumentProxy | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [zoom, setZoom] = useState(1);
  const [viewWidth, setViewWidth] = useState(0);
  /** Held in state, not a ref: the pages watch it to know when they come near. */
  const [scroller, setScroller] = useState<HTMLDivElement | null>(null);

  useEffect(() => {
    // pdf.js hands the buffer to its worker, which detaches it: it gets a copy.
    const task = getDocument({ data: new Uint8Array(bytes.slice(0)) });
    // A task destroyed below rejects with "Loading aborted"; that is not the file's fault.
    let stale = false;
    task.promise.then(
      (loaded) => {
        if (!stale) setPdf(loaded);
      },
      (reason: unknown) => {
        if (!stale) setError(String(reason));
      },
    );
    return () => {
      stale = true;
      void task.destroy();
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

  const changeZoom = (factor: number) => {
    setZoom((current) => Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, current * factor)));
  };
  const pageWidth = Math.max(0, viewWidth - PAGE_GUTTER_PX) * zoom;

  if (error !== null) return <DocumentNote>{t("document.failed", { reason: error })}</DocumentNote>;

  return (
    <div className="flex h-full flex-col">
      <div className="flex items-center gap-1 border-b border-line px-3 py-1 text-[12px] text-muted">
        <span className="tabular-nums">
          {pdf === null ? t("document.loading") : t("document.pages", { count: pdf.numPages })}
        </span>
        <span className="flex-1" />
        <ToolButton
          title={t("document.zoomOut")}
          onClick={() => {
            changeZoom(1 / ZOOM_STEP);
          }}
        >
          <ZoomOut size={13} />
        </ToolButton>
        <span className="w-12 text-center tabular-nums">{Math.round(zoom * 100)}%</span>
        <ToolButton
          title={t("document.zoomIn")}
          onClick={() => {
            changeZoom(ZOOM_STEP);
          }}
        >
          <ZoomIn size={13} />
        </ToolButton>
        <ToolButton
          title={t("document.fitWidth")}
          onClick={() => {
            setZoom(1);
          }}
        >
          <Maximize2 size={13} />
        </ToolButton>
      </div>
      <div ref={setScroller} className="min-h-0 flex-1 overflow-auto bg-elevated">
        <div className="flex flex-col items-center gap-4 py-4">
          {pdf !== null &&
            pageWidth > 0 &&
            Array.from({ length: pdf.numPages }, (_, index) => (
              <PdfPage key={index} pdf={pdf} number={index + 1} width={pageWidth} scroller={scroller} />
            ))}
        </div>
      </div>
    </div>
  );
}

function ToolButton({
  title,
  onClick,
  children,
}: {
  title: string;
  onClick: () => void;
  children: React.ReactNode;
}) {
  return (
    <button title={title} onClick={onClick} className="rounded p-1 hover:bg-elevated hover:text-fg">
      {children}
    </button>
  );
}

/** One page: sized from the start so the scrollbar is right, drawn when it nears the view. */
function PdfPage({
  pdf,
  number,
  width,
  scroller,
}: {
  pdf: PDFDocumentProxy;
  number: number;
  width: number;
  scroller: HTMLElement | null;
}) {
  const [page, setPage] = useState<PDFPageProxy | null>(null);
  const [near, setNear] = useState(false);
  const frame = useRef<HTMLDivElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);

  useEffect(() => {
    let stale = false;
    pdf.getPage(number).then((loaded) => {
      if (!stale) setPage(loaded);
    }, loggedAs("pdf-page"));
    return () => {
      stale = true;
    };
  }, [pdf, number]);

  useEffect(() => {
    const element = frame.current;
    if (element === null || scroller === null) return;
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) setNear(true);
      },
      { root: scroller, rootMargin: DRAW_AHEAD },
    );
    observer.observe(element);
    return () => {
      observer.disconnect();
    };
  }, [scroller]);

  const natural = page?.getViewport({ scale: 1 });
  const scale = natural === undefined ? 1 : width / natural.width;
  const height = natural === undefined ? width * Math.SQRT2 : natural.height * scale;

  useEffect(() => {
    const target = canvas.current;
    if (page === null || !near || target === null) return;
    // Drawn at the screen's own pixel density, so text stays sharp on a scaled display.
    const viewport = page.getViewport({ scale: scale * window.devicePixelRatio });
    target.width = Math.floor(viewport.width);
    target.height = Math.floor(viewport.height);
    const task = page.render({ canvas: target, viewport });
    task.promise.catch((error: unknown) => {
      // A newer size or the page leaving cancels a draw in flight; anything else is a real failure.
      const cancelled = error instanceof Error && error.name === "RenderingCancelledException";
      if (!cancelled) loggedAs("pdf-page")(error);
    });
    return () => {
      task.cancel();
    };
  }, [page, near, scale]);

  return (
    <div ref={frame} className="shrink-0 bg-white shadow-md" style={{ width, height }}>
      {near && <canvas ref={canvas} style={{ width, height }} />}
    </div>
  );
}
