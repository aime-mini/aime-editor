import { useEffect, useRef, useState, type RefObject } from "react";
import { getCurrentWebview, type DragDropEvent } from "@tauri-apps/api/webview";
import type { PhysicalPosition } from "@tauri-apps/api/dpi";
import { loggedAs } from "../stores/notices";

/**
 * Whether `position` lies inside `zone`. Tauri reports the pointer in physical
 * pixels and `getBoundingClientRect` answers in CSS pixels; on a 150% display
 * the two differ by half the window, which would make every drop miss.
 */
function isInside(zone: HTMLElement | null, position: PhysicalPosition): boolean {
  if (zone === null) return false;
  const { x, y } = position.toLogical(window.devicePixelRatio);
  const rect = zone.getBoundingClientRect();
  return x >= rect.left && x <= rect.right && y >= rect.top && y <= rect.bottom;
}

/**
 * Files and folders dropped onto `zone` from outside Aime - Explorer, Finder, a
 * desktop.
 *
 * Tauri delivers these with their paths on disk, which no webview does: the
 * DOM drop event hands over a `File` whose path is deliberately hidden, and a
 * path is what both the editor and an AI CLI act on. The webview hears every
 * drop on the page, so each zone takes only the ones that land on it.
 *
 * Returns whether a drag is over the zone right now, so it can show it will
 * take the drop.
 */
export function useExternalDrop(
  zone: RefObject<HTMLElement | null>,
  onDrop: (paths: string[]) => void,
): boolean {
  const [over, setOver] = useState(false);
  // The latest handler, read when a drop arrives: subscribing anew on every
  // render would leave windows in which a drop finds no listener.
  const latestOnDrop = useRef(onDrop);
  useEffect(() => {
    latestOnDrop.current = onDrop;
  });

  useEffect(() => {
    const follow = ({ payload }: { payload: DragDropEvent }) => {
      if (payload.type === "leave") {
        setOver(false);
        return;
      }
      const inside = isInside(zone.current, payload.position);
      if (payload.type === "drop") {
        setOver(false);
        if (inside) latestOnDrop.current(payload.paths);
        return;
      }
      setOver(inside);
    };
    // Subscribing is asynchronous: a zone gone before it finishes unsubscribes
    // as soon as it does, instead of leaving a listener behind.
    let unsubscribe: (() => void) | null = null;
    let gone = false;
    getCurrentWebview()
      .onDragDropEvent(follow)
      .then((stop) => {
        if (gone) stop();
        else unsubscribe = stop;
      })
      .catch(loggedAs("drop-listener"));
    return () => {
      gone = true;
      unsubscribe?.();
    };
  }, [zone]);

  return over;
}
