import { invoke } from "@tauri-apps/api/core";
import { translate } from "../i18n";
import { failedTo } from "../stores/notices";
import { useWorkspaceTabs } from "../stores/workspaceTabs";
import { fileNameOf } from "./dap/paths";
import { openOrReveal } from "./openOrReveal";
import type { PathKind } from "./pathKindsCache";

/**
 * Opens what was dropped on the editor: each file in a tab, each folder as a
 * workspace tab of its own - the folder a file manager drop most often means
 * "work on this". Files open in the order dropped, so the last one ends up in
 * front.
 */
export async function openDropped(paths: readonly string[]): Promise<void> {
  const kinds = await invoke<(PathKind | null)[]>("path_kinds", { paths });
  for (const [index, path] of paths.entries()) {
    const name = fileNameOf(path);
    if (kinds[index] === "dir") {
      await useWorkspaceTabs
        .getState()
        .open(path)
        .catch(failedTo(translate("pathLink.openFailed", { name })));
    } else {
      await openOrReveal(path).catch(failedTo(translate("notice.openFile", { name })));
    }
  }
}
