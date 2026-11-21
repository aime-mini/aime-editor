//! Which changed paths of a workspace git ignores.
//!
//! A folder written to constantly - a browser profile, a cache, build output -
//! is usually ignored, and none of what follows a change in the workspace (git
//! status, the task list, every message re-checking the paths it names) has
//! anything to learn from it. Git decides (`git check-ignore`), so nested
//! `.gitignore` files, `info/exclude` and the global excludes all count. The
//! ignored folders found are remembered: git cannot re-include anything under
//! an excluded folder, so every later change inside one is known without asking.
//!
//! A workspace may be a folder of several repositories rather than one. Git
//! fails a whole `check-ignore` call (exit 128) when a single path lies outside
//! the repository it was run in, so each path is put to the repository nearest
//! to it.

use std::collections::{BTreeMap, BTreeSet};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};

/// The file whose change can make a remembered folder no longer ignored.
const GITIGNORE: &str = ".gitignore";

/// The entry that makes a folder the top of a repository: a directory in a
/// clone, a file in a linked worktree or a submodule.
const GIT_ENTRY: &str = ".git";

/// `git check-ignore`'s exit codes: some paths ignored, none ignored. Anything
/// else (128) means it could not tell - the folder is not in a repository, or a
/// path lies outside it - and then nothing is treated as ignored.
const SOME_IGNORED: i32 = 0;
const NONE_IGNORED: i32 = 1;

/// The changed paths of one batch, told apart.
#[derive(Debug, Default, PartialEq, Eq)]
pub struct Split {
    pub kept: Vec<String>,
    pub ignored: Vec<String>,
}

pub struct GitIgnored {
    root: PathBuf,
    /// Folders git ignores, each the topmost ignored one on its branch.
    folders: Vec<PathBuf>,
}

impl GitIgnored {
    pub fn new(root: &Path) -> Self {
        Self {
            root: root.to_path_buf(),
            folders: Vec::new(),
        }
    }

    /// Splits `paths` into the ones git keeps and the ones it ignores.
    pub fn split(&mut self, paths: Vec<String>) -> Split {
        if paths.iter().any(|path| Path::new(path).ends_with(GITIGNORE)) {
            self.folders.clear();
        }
        let (known, unknown): (Vec<String>, Vec<String>) = paths
            .into_iter()
            .partition(|path| self.in_ignored_folder(Path::new(path)));
        let mut split = Split {
            kept: Vec::new(),
            ignored: known,
        };
        for (repository, paths) in self.by_repository(unknown) {
            let ignored = ask_git_or_log(&repository, &with_folders_above(&repository, &paths));
            for path in paths {
                if let Some(folder) = topmost_ignored_folder(&repository, Path::new(&path), &ignored) {
                    if !self.folders.contains(&folder) {
                        self.folders.push(folder);
                    }
                    split.ignored.push(path);
                } else if ignored.contains(&path) {
                    split.ignored.push(path);
                } else {
                    split.kept.push(path);
                }
            }
        }
        split
    }

    fn in_ignored_folder(&self, path: &Path) -> bool {
        self.folders.iter().any(|folder| path.starts_with(folder))
    }

    /// Groups `paths` by the folder git is asked in for each of them.
    fn by_repository(&self, paths: Vec<String>) -> BTreeMap<PathBuf, Vec<String>> {
        let mut groups: BTreeMap<PathBuf, Vec<String>> = BTreeMap::new();
        for path in paths {
            groups
                .entry(self.repository_of(Path::new(&path)))
                .or_default()
                .push(path);
        }
        groups
    }

    /// The nearest folder at or below the root that tops a repository holding
    /// `path`. Without one, the root itself: it may lie inside a repository
    /// further up, and if it does not, git answers that it cannot tell.
    fn repository_of(&self, path: &Path) -> PathBuf {
        path.ancestors()
            .skip(1)
            .take_while(|folder| folder.starts_with(&self.root))
            .find(|folder| folder.join(GIT_ENTRY).exists())
            .unwrap_or(&self.root)
            .to_path_buf()
    }
}

/// The folders between `top` and `path`, below `top`: asked about with the
/// paths, they say which folder made a path ignored.
fn folders_between(top: &Path, path: &Path) -> Vec<PathBuf> {
    path.ancestors()
        .skip(1)
        .take_while(|folder| folder.starts_with(top) && *folder != top)
        .map(Path::to_path_buf)
        .collect()
}

fn with_folders_above(top: &Path, paths: &[String]) -> Vec<String> {
    let mut asked: BTreeSet<String> = paths.iter().cloned().collect();
    for path in paths {
        for folder in folders_between(top, Path::new(path)) {
            asked.insert(folder.to_string_lossy().into_owned());
        }
    }
    asked.into_iter().collect()
}

fn topmost_ignored_folder(top: &Path, path: &Path, ignored: &BTreeSet<String>) -> Option<PathBuf> {
    folders_between(top, path)
        .into_iter()
        .rev()
        .find(|folder| ignored.contains(folder.to_string_lossy().as_ref()))
}

/// What git ignores among `paths` in `folder`; nothing when git cannot be
/// asked, which is reported rather than mistaken for an answer.
fn ask_git_or_log(folder: &Path, paths: &[String]) -> BTreeSet<String> {
    ask_git(folder, paths).unwrap_or_else(|err| {
        eprintln!(
            "[git_ignored] could not ask git what it ignores in {}: {err}",
            folder.display()
        );
        BTreeSet::new()
    })
}

/// Asks git which of `paths` it ignores in `root`; it answers with the paths
/// as they were given.
fn ask_git(root: &Path, paths: &[String]) -> Result<BTreeSet<String>, String> {
    let mut command = Command::new("git");
    command
        .arg("-C")
        .arg(root)
        .args(["check-ignore", "--stdin", "-z"])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
    }
    let mut child = command.spawn().map_err(|e| format!("git not available: {e}"))?;
    let mut stdin = child.stdin.take().ok_or("could not write to git")?;
    let input: Vec<u8> = paths.iter().flat_map(|path| path.bytes().chain([0])).collect();
    // Written beside the read: git answers while it reads, and a long answer
    // filling its pipe would otherwise stall both sides.
    let writer = std::thread::spawn(move || stdin.write_all(&input));
    let output = child.wait_with_output().map_err(|e| e.to_string())?;
    writer
        .join()
        .map_err(|_| "the writer to git panicked".to_string())?
        .map_err(|e| format!("could not hand git the paths: {e}"))?;
    match output.status.code() {
        Some(SOME_IGNORED | NONE_IGNORED) => Ok(String::from_utf8_lossy(&output.stdout)
            .split('\0')
            .filter(|path| !path.is_empty())
            .map(str::to_string)
            .collect()),
        _ => Ok(BTreeSet::new()),
    }
}

#[cfg(test)]
mod tests {
    use super::{GitIgnored, Split};
    use std::path::{Path, PathBuf};

    fn git(dir: &Path, args: &[&str]) {
        let out = std::process::Command::new("git")
            .args(args)
            .current_dir(dir)
            .output()
            .expect("git runs");
        assert!(
            out.status.success(),
            "git {args:?}: {}",
            String::from_utf8_lossy(&out.stderr)
        );
    }

    /// A repository ignoring a browser-profile folder and log files.
    fn workspace(name: &str) -> PathBuf {
        let root = std::env::temp_dir().join(format!("aime-git-ignored-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(root.join("data/profile/Cache")).expect("mkdir");
        std::fs::create_dir_all(root.join("src")).expect("mkdir");
        git(&root, &["init", "-q"]);
        std::fs::write(root.join(".gitignore"), "data/profile/\n*.log\n").expect("write");
        root
    }

    fn path(root: &Path, relative: &str) -> String {
        root.join(relative).to_string_lossy().into_owned()
    }

    #[test]
    fn tells_the_paths_git_ignores_from_the_ones_it_keeps() {
        let root = workspace("split");
        let cache = path(&root, "data/profile/Cache/f_1");
        let log = path(&root, "src/run.log");
        let source = path(&root, "src/main.ts");
        let split = GitIgnored::new(&root).split(vec![cache.clone(), log.clone(), source.clone()]);
        assert_eq!(
            split,
            Split {
                kept: vec![source],
                ignored: vec![cache, log]
            }
        );
        std::fs::remove_dir_all(&root).expect("clean up");
    }

    #[test]
    fn remembers_an_ignored_folder_and_forgets_it_when_the_ignore_file_changes() {
        let root = workspace("remember");
        let mut ignored = GitIgnored::new(&root);
        ignored.split(vec![path(&root, "data/profile/Cache/f_1")]);
        assert_eq!(ignored.folders, vec![root.join("data/profile")]);
        // Known now without asking: the folder is remembered.
        assert!(ignored.in_ignored_folder(&root.join("data/profile/Cache/f_2")));

        std::fs::write(root.join(".gitignore"), "*.log\n").expect("write");
        let split = ignored.split(vec![
            path(&root, ".gitignore"),
            path(&root, "data/profile/Cache/f_3"),
        ]);
        assert_eq!(split.ignored, Vec::<String>::new());
        assert!(ignored.folders.is_empty());
        std::fs::remove_dir_all(&root).expect("clean up");
    }

    #[test]
    fn asks_each_repository_of_a_folder_that_holds_several() {
        let root = std::env::temp_dir().join(format!("aime-git-ignored-several-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        for (repository, ignores) in [("shop", "build/\n"), ("admin", "*.log\n")] {
            let folder = root.join(repository);
            std::fs::create_dir_all(folder.join("build")).expect("mkdir");
            git(&folder, &["init", "-q"]);
            std::fs::write(folder.join(".gitignore"), ignores).expect("write");
        }
        let build_output = path(&root, "shop/build/app.dll");
        let source = path(&root, "shop/Program.cs");
        let log = path(&root, "admin/run.log");
        let admin_build = path(&root, "admin/build/app.dll");
        // Outside every repository: git cannot tell, and that must not spoil
        // the answers of the repositories asked beside it.
        let notes = path(&root, "notes.txt");

        let mut ignored = GitIgnored::new(&root);
        let split = ignored.split(vec![
            build_output.clone(),
            source.clone(),
            log.clone(),
            admin_build.clone(),
            notes.clone(),
        ]);
        let sorted = |mut paths: Vec<String>| {
            paths.sort();
            paths
        };
        assert_eq!(sorted(split.ignored), sorted(vec![build_output, log]));
        assert_eq!(sorted(split.kept), sorted(vec![source, admin_build, notes]));
        assert_eq!(ignored.folders, vec![root.join("shop/build")]);
        std::fs::remove_dir_all(&root).expect("clean up");
    }

    #[test]
    fn keeps_everything_in_a_folder_that_is_not_a_repository() {
        let root = std::env::temp_dir().join(format!("aime-git-ignored-bare-{}", std::process::id()));
        std::fs::create_dir_all(&root).expect("mkdir");
        let file = path(&root, "notes.txt");
        let split = GitIgnored::new(&root).split(vec![file.clone()]);
        assert_eq!(split.kept, vec![file]);
        std::fs::remove_dir_all(&root).expect("clean up");
    }
}
