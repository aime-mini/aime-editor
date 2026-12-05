import { create } from "zustand";
import { invoke } from "@tauri-apps/api/core";
import { listenHere } from "../lib/workspaceEvents";
import { touchesListedFolder } from "../lib/listedFolders";
import { announceFileSaved } from "../lib/savedFiles";
import { open } from "@tauri-apps/plugin-dialog";
import { translate } from "../i18n";
import type { DiskState } from "../lib/workspaceSession";
import { useAi } from "./ai";
import { useRecent } from "./recent";

/** The unsaved state of a file that is open but not currently shown. */
interface TabBuffer {
  content: string;
  savedContent: string;
}

/**
 * Why an unsaved file needs a word when it comes back: the disk moved on while
 * Aime was closed. "unchanged" needs none, so it never appears here.
 */
export type DiskNotice = Exclude<DiskState, "unchanged">;

/** A workspace as it was left, read back and checked against the disk (`stores/workspaceSession.ts`). */
export interface ResumedWorkspace {
  /** In tab order; files that could not come back are already left out. */
  tabs: string[];
  /** The text each file comes back with. */
  files: Record<string, TabBuffer>;
  notices: Record<string, DiskNotice>;
  active: string | null;
  cloudOpen: boolean;
  expanded: string[];
}

interface WorkspaceState {
  rootPath: string | null;
  /**
   * Files open in the editor, in tab order. The active one is `openFilePath`,
   * whose live text is `fileContent`/`savedContent`; the others keep their
   * text in `buffers`. One buffer per file and never two copies of the same
   * one, so a tab cannot drift out of sync with what is being edited.
   */
  openTabs: string[];
  buffers: Record<string, TabBuffer | undefined>;
  openFilePath: string | null;
  /** Repo-relative path shown in the diff view; null = normal editor. */
  diffPath: string | null;
  /** Commit whose patch is shown in the commit view; null = normal editor. */
  commitHash: string | null;
  /** Repo-relative path open in the merge-conflict resolver; null = normal editor. */
  conflictPath: string | null;
  /** Repo-relative path open in the full-file blame view; null = normal editor. */
  blamePath: string | null;
  /**
   * The work item open in the editor area; null = normal editor. It lives here
   * with the other views that take over the middle of the window, because that
   * is what it is: a description worth reading is worth the room, and the
   * sidebar has none.
   */
  workItemId: string | null;
  /** True while a Task Run has the editor area. */
  runOpen: boolean;
  /** True while the cloud panel has the editor area. */
  cloudOpen: boolean;
  flowsOpen: boolean;
  fileContent: string;
  /** Content as last loaded/saved — dirty is a comparison against this, so undoing back to it clears the flag. */
  savedContent: string;
  dirty: boolean;
  treeVersion: number; // bump to make FileTree reload
  /**
   * Bumped when a path git ignores changed in a folder the tree lists: the
   * tree reloads its listings, and nothing else that follows `treeVersion`
   * runs for it.
   */
  listingVersion: number;
  /**
   * Bumped when a repository changed where it stands - a commit, a staged
   * file, a merge finished - from outside Aime. Only git's own view of the
   * workspace follows it.
   */
  gitVersion: number;
  /** Folders open in the file tree - kept here, not in each row, so they outlive a restart. */
  expandedDirs: string[];
  /** Files that came back with unsaved text the disk no longer matches. */
  diskNotices: Record<string, DiskNotice | undefined>;

  openFolder: () => Promise<void>;
  /** Makes `path` the workspace root and starts watching it (dialog + CLI entry points). */
  adoptFolder: (path: string) => Promise<void>;
  /** Returns to the welcome screen: flushes the AI session, stops the watcher. */
  closeFolder: () => void;
  /**
   * Puts back a workspace as it was left. Tabs opened while it was being read
   * stay, after the ones that come back, and whatever is on screen stays there.
   */
  resume: (root: string, resumed: ResumedWorkspace) => void;
  setDirExpanded: (path: string, expanded: boolean) => void;
  /** Keeps the unsaved text a notice was about, and drops the notice. */
  dismissDiskNotice: (path: string) => void;
  /** Gives up the unsaved text for what the disk holds, closing a tab whose file is gone. */
  takeDiskVersion: (path: string) => Promise<void>;
  openFile: (path: string) => Promise<void>;
  /** Shows an already-open file, parking the current one's unsaved text. */
  activateTab: (path: string) => void;
  /** Closes one tab; the neighbour takes over when the active tab goes. */
  closeTab: (path: string) => void;
  /** Closes several tabs, the one in front last, so the view changes once. */
  closeTabs: (paths: readonly string[]) => void;
  openDiff: (relativePath: string) => void;
  closeDiff: () => void;
  openCommit: (hash: string) => void;
  openConflict: (relativePath: string) => void;
  openBlame: (relativePath: string) => void;
  /** Shows one work item in the editor area (the panel hands over its id). */
  openWorkItem: (id: string) => void;
  /** Gives the editor area to the running Task Run. */
  openRun: () => void;
  closeRun: () => void;
  openCloud: () => void;
  closeCloud: () => void;
  /** Gives the editor area to the flow designer and run views (see `FLOWS_TAB`). */
  openFlows: () => void;
  closeFlows: () => void;
  setContent: (content: string) => void;
  saveFile: () => Promise<void>;
  /**
   * Writes one open file, whether its text is the live buffer or parked behind
   * another tab. Auto save needs the parked case: a save armed a second ago is
   * about the file it was armed for, not about whatever is on screen when it
   * finally fires.
   */
  saveBuffer: (path: string) => Promise<void>;
  reloadOpenFile: () => Promise<void>;
  refreshTree: () => void;
  /** Keeps the editor consistent after fs operations from the file tree. */
  handlePathDeleted: (path: string) => void;
  handlePathRenamed: (from: string, to: string) => void;
}

/**
 * Opening a file leaves whatever special view was showing.
 *
 * Every view that can own the editor area belongs here. One that is added to
 * the openers by hand instead gets missed by exactly the paths nobody thought
 * of - `cloudOpen` was, and a file opened while the cloud panel was up simply
 * did not appear.
 */
const CLOSE_SPECIAL_VIEWS = {
  diffPath: null,
  commitHash: null,
  conflictPath: null,
  blamePath: null,
  workItemId: null,
  cloudOpen: false,
  flowsOpen: false,
} as const;

/**
 * The cloud panel's place in the tab strip.
 *
 * It sits in `openTabs` beside the files, under a name no file can have, so a
 * file opened over it puts it behind rather than closing it, and closing the
 * last file brings it back the way any neighbouring tab comes back, instead of
 * the panel vanishing the moment a file is opened and having to be reopened
 * from the status bar every time. Only the X on the tab, or on the
 * panel itself, closes it.
 */
export const CLOUD_TAB = "aime://cloud";

/** The flows designer's place in the tab strip, kept the way the cloud panel is. */
export const FLOWS_TAB = "aime://flows";

/** Whether a tab name is one of Aime's own views rather than a file. */
export function isSpecialTab(path: string): boolean {
  return path === CLOUD_TAB || path === FLOWS_TAB;
}

/** True for the path itself and for anything inside it, on either separator. */
function isUnder(path: string, ancestor: string): boolean {
  return path === ancestor || path.startsWith(`${ancestor}\\`) || path.startsWith(`${ancestor}/`);
}

/** Moves the live buffer into the parked ones, so nothing unsaved is lost. */
function parkActive(state: WorkspaceState): Record<string, TabBuffer | undefined> {
  const buffers = { ...state.buffers };
  if (state.openFilePath) {
    buffers[state.openFilePath] = { content: state.fileContent, savedContent: state.savedContent };
  }
  return buffers;
}

/** A record without one entry - a file whose text is about to become live, or gone. */
function without<T>(record: Record<string, T>, path: string): Record<string, T> {
  return Object.fromEntries(Object.entries(record).filter(([key]) => key !== path));
}

/** What a workspace starts from before anything is opened in it. */
const EMPTY_EDITOR: Pick<
  WorkspaceState,
  | "openTabs"
  | "buffers"
  | "openFilePath"
  | "fileContent"
  | "savedContent"
  | "dirty"
  | "expandedDirs"
  | "diskNotices"
  | "cloudOpen"
  | "flowsOpen"
> = {
  openTabs: [],
  buffers: {},
  openFilePath: null,
  fileContent: "",
  savedContent: "",
  dirty: false,
  expandedDirs: [],
  diskNotices: {},
  // The panel is a tab like any other, and the tabs are the folder's.
  cloudOpen: false,
  flowsOpen: false,
};

let fsListenerReady = false;

export const useWorkspace = create<WorkspaceState>((set, get) => {
  /** The open file changed on disk: shown as it is now, unless it has edits of its own. */
  const reloadIfOpen = (changedPaths: string[]) => {
    const { openFilePath, dirty } = get();
    if (openFilePath && !dirty && changedPaths.includes(openFilePath)) {
      get()
        .reloadOpenFile()
        .catch((err: unknown) => {
          // Deleted or locked mid-write — keep the buffer; the tree already updated.
          console.warn("reload after fs change failed:", err);
        });
    }
  };

  /**
   * Reacts to the backend's debounced change events: `fs:changed` refreshes
   * everything that reads the workspace; `fs:ignored-changed` - paths git
   * ignores - only the listing of a folder on screen, and the open file;
   * `git:changed` only git's own view.
   */
  const ensureFsListener = async () => {
    if (fsListenerReady) return;
    fsListenerReady = true;
    await listenHere<string[]>("fs:changed", ({ payload: changedPaths }) => {
      get().refreshTree();
      reloadIfOpen(changedPaths);
    });
    await listenHere("git:changed", () => {
      set((s) => ({ gitVersion: s.gitVersion + 1 }));
    });
    await listenHere<string[]>("fs:ignored-changed", ({ payload: changedPaths }) => {
      const { rootPath, expandedDirs } = get();
      const listed = rootPath === null ? expandedDirs : [rootPath, ...expandedDirs];
      if (touchesListedFolder(changedPaths, listed)) set((s) => ({ listingVersion: s.listingVersion + 1 }));
      reloadIfOpen(changedPaths);
    });
  };

  return {
    rootPath: null,
    openTabs: [],
    buffers: {},
    openFilePath: null,
    diffPath: null,
    commitHash: null,
    conflictPath: null,
    blamePath: null,
    workItemId: null,
    runOpen: false,
    cloudOpen: false,
    flowsOpen: false,
    fileContent: "",
    savedContent: "",
    dirty: false,
    treeVersion: 0,
    listingVersion: 0,
    gitVersion: 0,
    expandedDirs: [],
    diskNotices: {},

    openFolder: async () => {
      const selected = await open({
        directory: true,
        multiple: false,
        title: translate("dialog.openFolderTitle"),
      });
      if (typeof selected !== "string") return;
      // A folder already open stays open: the new one becomes a tab of its
      // own beside it (`src-tauri/src/workspaces.rs`). Only the welcome screen
      // is replaced in place.
      if (get().rootPath === null) await get().adoptFolder(selected);
      else await invoke("workspace_open", { folder: selected });
    },

    adoptFolder: async (path: string) => {
      useRecent.getState().remember(path);
      set({ ...EMPTY_EDITOR, rootPath: path, treeVersion: get().treeVersion + 1 });
      try {
        await ensureFsListener();
        await invoke("watch_workspace", { path });
      } catch (err: unknown) {
        // The editor still works without live updates — don't block folder opening.
        console.error("failed to start workspace watcher:", err);
      }
    },

    closeFolder: () => {
      useAi.getState().closeProject();
      invoke("unwatch_workspace").catch((err: unknown) => {
        console.error("failed to stop workspace watcher:", err);
      });
      set({ ...EMPTY_EDITOR, rootPath: null });
    },

    resume: (root, resumed) => {
      const state = get();
      if (state.rootPath !== root) return; // another folder was opened meanwhile
      const opened = new Set(state.openTabs);
      // What was opened while the snapshot was read is newer than the snapshot.
      const buffers = parkActive(state);
      for (const [path, buffer] of Object.entries(resumed.files)) {
        if (!opened.has(path)) buffers[path] = buffer;
      }
      const returning = new Set(resumed.tabs);
      const openTabs = [...resumed.tabs, ...state.openTabs.filter((tab) => !returning.has(tab))];
      const candidate = state.openFilePath ?? resumed.active;
      const active = candidate !== null && buffers[candidate] ? candidate : null;
      const live = active === null ? undefined : buffers[active];
      set({
        openTabs,
        buffers: active === null ? buffers : without(buffers, active),
        openFilePath: active,
        fileContent: live?.content ?? "",
        savedContent: live?.savedContent ?? "",
        dirty: live ? live.content !== live.savedContent : false,
        cloudOpen:
          state.cloudOpen || (state.openFilePath === null && resumed.cloudOpen && returning.has(CLOUD_TAB)),
        expandedDirs: [...new Set([...resumed.expanded, ...state.expandedDirs])],
        diskNotices: { ...resumed.notices, ...state.diskNotices },
      });
    },

    setDirExpanded: (path, expanded) => {
      set((s) => {
        if (expanded === s.expandedDirs.includes(path)) return {};
        return {
          expandedDirs: expanded ? [...s.expandedDirs, path] : s.expandedDirs.filter((dir) => dir !== path),
        };
      });
    },

    dismissDiskNotice: (path) => {
      set((s) => ({ diskNotices: without(s.diskNotices, path) }));
    },

    takeDiskVersion: async (path) => {
      if (get().diskNotices[path] === "missing") {
        get().closeTab(path); // takes the notice with it
        return;
      }
      // Read before anything is let go: a read that fails leaves the text and
      // the notice about it exactly as they were.
      const content = await invoke<string>("read_file", { path });
      set((s) => {
        const diskNotices = without(s.diskNotices, path);
        if (s.openFilePath === path) {
          return { diskNotices, fileContent: content, savedContent: content, dirty: false };
        }
        const buffer = s.buffers[path];
        return buffer
          ? { diskNotices, buffers: { ...s.buffers, [path]: { content, savedContent: content } } }
          : { diskNotices };
      });
    },

    openFile: async (path: string) => {
      // Reopening a file that is already in a tab must not lose its edits.
      if (get().openTabs.includes(path)) {
        get().activateTab(path);
        return;
      }
      const content = await invoke<string>("read_file", { path });
      set((s) => ({
        openTabs: [...s.openTabs, path],
        buffers: parkActive(s),
        openFilePath: path,
        fileContent: content,
        savedContent: content,
        dirty: false,
        ...CLOSE_SPECIAL_VIEWS,
      }));
    },

    activateTab: (path: string) => {
      if (path === CLOUD_TAB) {
        get().openCloud();
        return;
      }
      if (path === FLOWS_TAB) {
        get().openFlows();
        return;
      }
      const state = get();
      if (state.openFilePath === path) {
        set(CLOSE_SPECIAL_VIEWS);
        return;
      }
      const buffer = state.buffers[path];
      if (!buffer) return;
      // Its parked text becomes the live buffer.
      const buffers = without(parkActive(state), path);
      set({
        buffers,
        openFilePath: path,
        fileContent: buffer.content,
        savedContent: buffer.savedContent,
        dirty: buffer.content !== buffer.savedContent,
        ...CLOSE_SPECIAL_VIEWS,
      });
    },

    closeTab: (path: string) => {
      if (path === CLOUD_TAB) {
        get().closeCloud();
        return;
      }
      if (path === FLOWS_TAB) {
        get().closeFlows();
        return;
      }
      const state = get();
      const openTabs = state.openTabs.filter((tab) => tab !== path);
      const buffers = without(state.buffers, path);
      const diskNotices = without(state.diskNotices, path);
      if (state.openFilePath !== path) {
        set({ openTabs, buffers, diskNotices });
        return;
      }
      // The active tab went: show the one that took its place, else the last.
      const index = state.openTabs.indexOf(path);
      const next = openTabs[index] ?? openTabs[openTabs.length - 1];
      if (!next || isSpecialTab(next)) {
        set({
          openTabs,
          buffers,
          diskNotices,
          openFilePath: null,
          fileContent: "",
          savedContent: "",
          dirty: false,
          cloudOpen: next === CLOUD_TAB,
          flowsOpen: next === FLOWS_TAB,
        });
        return;
      }
      const buffer = buffers[next];
      set({
        openTabs,
        diskNotices,
        buffers: without(buffers, next),
        openFilePath: next,
        fileContent: buffer?.content ?? "",
        savedContent: buffer?.savedContent ?? "",
        dirty: buffer ? buffer.content !== buffer.savedContent : false,
      });
    },

    closeTabs: (paths) => {
      const { openFilePath, cloudOpen, flowsOpen } = get();
      const front = cloudOpen ? CLOUD_TAB : flowsOpen ? FLOWS_TAB : openFilePath;
      for (const path of paths) if (path !== front) get().closeTab(path);
      if (front !== null && paths.includes(front)) get().closeTab(front);
    },

    // Every opener below starts from CLOSE_SPECIAL_VIEWS and names only its
    // own view. Listing the others by hand is how `openCommit` came to leave
    // `cloudOpen` alone - and a commit clicked while the cloud panel was up did
    // nothing at all.
    openDiff: (relativePath: string) => {
      set({ ...CLOSE_SPECIAL_VIEWS, diffPath: relativePath });
    },

    closeDiff: () => {
      set(CLOSE_SPECIAL_VIEWS);
    },

    openCommit: (hash: string) => {
      set({ ...CLOSE_SPECIAL_VIEWS, commitHash: hash });
    },

    openConflict: (relativePath: string) => {
      set({ ...CLOSE_SPECIAL_VIEWS, conflictPath: relativePath });
    },

    openBlame: (relativePath: string) => {
      set({ ...CLOSE_SPECIAL_VIEWS, blamePath: relativePath });
    },

    openWorkItem: (id: string) => {
      set({ ...CLOSE_SPECIAL_VIEWS, workItemId: id, runOpen: false });
    },

    openRun: () => {
      set({ ...CLOSE_SPECIAL_VIEWS, runOpen: true });
    },

    closeRun: () => {
      set({ runOpen: false });
    },

    openCloud: () => {
      set((s) => ({
        ...CLOSE_SPECIAL_VIEWS,
        cloudOpen: true,
        runOpen: false,
        openTabs: s.openTabs.includes(CLOUD_TAB) ? s.openTabs : [...s.openTabs, CLOUD_TAB],
      }));
    },

    closeCloud: () => {
      // The file that was behind the panel is still `openFilePath`, so it
      // shows again on its own.
      set((s) => ({ cloudOpen: false, openTabs: s.openTabs.filter((tab) => tab !== CLOUD_TAB) }));
    },

    openFlows: () => {
      set((s) => ({
        ...CLOSE_SPECIAL_VIEWS,
        flowsOpen: true,
        runOpen: false,
        openTabs: s.openTabs.includes(FLOWS_TAB) ? s.openTabs : [...s.openTabs, FLOWS_TAB],
      }));
    },

    closeFlows: () => {
      set((s) => ({ flowsOpen: false, openTabs: s.openTabs.filter((tab) => tab !== FLOWS_TAB) }));
    },

    setContent: (content: string) => {
      set({ fileContent: content, dirty: content !== get().savedContent });
    },

    saveFile: async () => {
      const { openFilePath } = get();
      if (openFilePath) await get().saveBuffer(openFilePath);
    },

    saveBuffer: async (path: string) => {
      const state = get();
      const content = state.openFilePath === path ? state.fileContent : state.buffers[path]?.content;
      if (content === undefined) return; // the tab was closed while the save waited
      await invoke("write_file", { path, content });
      announceFileSaved(path);
      set((s) => {
        // Comparing against the text that reached the disk, not clearing a flag:
        // anything typed while the write was in flight is still unsaved.
        if (s.openFilePath === path) return { savedContent: content, dirty: s.fileContent !== content };
        const buffer = s.buffers[path];
        return buffer ? { buffers: { ...s.buffers, [path]: { ...buffer, savedContent: content } } } : {};
      });
    },

    reloadOpenFile: async () => {
      const { openFilePath, dirty } = get();
      if (!openFilePath || dirty) return;
      const content = await invoke<string>("read_file", { path: openFilePath });
      set({ fileContent: content, savedContent: content });
    },

    refreshTree: () => {
      set((s) => ({ treeVersion: s.treeVersion + 1 }));
    },

    handlePathDeleted: (path: string) => {
      // A deleted folder takes every file under it with it.
      get()
        .openTabs.filter((tab) => isUnder(tab, path))
        .forEach((tab) => {
          get().closeTab(tab);
        });
      set((s) => ({ expandedDirs: s.expandedDirs.filter((dir) => !isUnder(dir, path)) }));
    },

    handlePathRenamed: (from: string, to: string) => {
      const state = get();
      const rename = (tab: string) => (isUnder(tab, from) ? to + tab.slice(from.length) : tab);
      const buffers: Record<string, TabBuffer | undefined> = {};
      for (const [tab, buffer] of Object.entries(state.buffers)) buffers[rename(tab)] = buffer;
      const diskNotices: Record<string, DiskNotice | undefined> = {};
      for (const [tab, notice] of Object.entries(state.diskNotices)) diskNotices[rename(tab)] = notice;
      set({
        openTabs: state.openTabs.map(rename),
        buffers,
        diskNotices,
        openFilePath: state.openFilePath ? rename(state.openFilePath) : null,
        expandedDirs: state.expandedDirs.map(rename),
      });
    },
  };
});
