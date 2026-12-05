import { useRef, type ReactNode } from "react";
import { useT } from "../i18n";
import { openDropped } from "../lib/openDropped";
import { useExternalDrop } from "./useExternalDrop";

/**
 * The editor area as a place to drop files and folders from outside Aime: a
 * file opens in a tab, a folder as a workspace tab. Wraps the whole area, so a
 * drop works whatever the editor is showing - a file, a diff, or nothing yet.
 */
export function EditorDropZone({ children }: { children: ReactNode }) {
  const zone = useRef<HTMLDivElement>(null);
  const t = useT();
  const dragOver = useExternalDrop(zone, (paths) => {
    void openDropped(paths);
  });

  return (
    <div ref={zone} className="relative h-full">
      {children}
      {dragOver && (
        <div className="pointer-events-none absolute inset-1 z-20 flex items-center justify-center rounded-lg border-2 border-dashed border-accent bg-accent-soft/70">
          <span className="rounded-md bg-panel px-3 py-1.5 text-sm font-medium text-accent shadow">
            {t("editor.dropToOpen")}
          </span>
        </div>
      )}
    </div>
  );
}
