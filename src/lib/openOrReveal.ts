import { invoke } from "@tauri-apps/api/core";
import { revealItemInDir } from "@tauri-apps/plugin-opener";
import { useWorkspace } from "../stores/workspace";
import { openAtLine } from "./editorOpener";
import { documentKindOf } from "./fileViews";

/**
 * Opens a file the way a person asked to: in a tab when Aime can show it - its
 * text, or the document a PDF, Word file or spreadsheet is - and otherwise
 * selected in the system's file manager, where the program that plays a video
 * is one double-click away. Doing nothing for a file the editor cannot read
 * looks broken; showing it as text shows noise.
 */
export async function openOrReveal(path: string, line?: number): Promise<void> {
  if (documentKindOf(path) !== null) {
    await useWorkspace.getState().openFile(path);
    return;
  }
  if (!(await invoke<boolean>("opens_as_text", { path }))) {
    await revealItemInDir(path);
    return;
  }
  if (line === undefined) await useWorkspace.getState().openFile(path);
  else await openAtLine(path, line);
}
