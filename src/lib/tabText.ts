import { invoke } from "@tauri-apps/api/core";
import { documentKindOf } from "./fileViews";
import type { PathKind } from "./pathKindsCache";

/**
 * The text a file's tab holds. A document has none - its view reads the bytes
 * itself - but is still asked after, so a document that is gone fails here the
 * way a text file does.
 */
export async function readTabText(path: string): Promise<string> {
  if (documentKindOf(path) === null) return invoke<string>("read_file", { path });
  const [kind] = await invoke<(PathKind | null)[]>("path_kinds", { paths: [path] });
  if (kind !== "file") throw new Error(`${path} is not a file on disk`);
  return "";
}
