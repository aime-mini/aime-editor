//! The processes Aime starts, ended when Aime ends.
//!
//! Every CLI Aime runs is spawned with `AIME_OWNER` set to Aime's own pid, and
//! the variable passes on to whatever that CLI starts in turn. When the app
//! exits, everything still alive carrying the mark is ended - an AI turn still
//! working, the helpers it started, a language server - so none of it outlives
//! the window that started it. Ancestry would not do: a shim's child and a job
//! started in the background lose their parent, the environment they keep.
//!
//! The pid in the value is what keeps a second Aime running beside this one
//! (a build under another identifier) from ending this one's processes.

use std::ffi::OsString;
use std::sync::Once;
use sysinfo::{Pid, ProcessRefreshKind, ProcessesToUpdate, System, UpdateKind};
use tokio::process::Command;

/// The variable that marks every process Aime starts.
const OWNER_MARK: &str = "AIME_OWNER";

/// Marks a process as this app's, and through it everything it starts.
pub(crate) fn mark(command: &mut Command) {
    mark_for(command, &this_app());
}

/// Ends every process alive now that carries this app's mark. Blocking, and
/// meant for the moment the app exits, when nothing is waiting on it. Runs
/// once however often it is called: the event loop can report its exit twice.
pub(crate) fn end_all() {
    static ENDED: Once = Once::new();
    ENDED.call_once(|| end_marked_by(&this_app()));
}

/// The owner every process this app starts is marked with.
fn this_app() -> String {
    std::process::id().to_string()
}

fn mark_for(command: &mut Command, owner: &str) {
    command.env(OWNER_MARK, owner);
}

/// Ends `owner`'s processes, then looks again: a kill that fails is most often
/// a process already gone with its parent, so only what is still alive
/// afterwards is reported.
fn end_marked_by(owner: &str) {
    let mut system = System::new();
    for pid in marked_by(&mut system, owner) {
        if let Some(process) = system.process(pid) {
            process.kill();
        }
    }
    // A fresh look: the first one holds handles that keep an ended process listed.
    let survivors = marked_by(&mut System::new(), owner);
    if !survivors.is_empty() {
        eprintln!("[owned_processes] still running after the app's exit: {survivors:?}");
    }
}

/// The processes alive now whose environment carries `owner`'s mark.
fn marked_by(system: &mut System, owner: &str) -> Vec<Pid> {
    system.refresh_processes_specifics(
        ProcessesToUpdate::All,
        true,
        ProcessRefreshKind::nothing().with_environ(UpdateKind::Always),
    );
    let mark = OsString::from(format!("{OWNER_MARK}={owner}"));
    system
        .processes()
        .iter()
        .filter(|(_, process)| process.environ().contains(&mark))
        .map(|(pid, _)| *pid)
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::process::Stdio;
    use std::time::Duration;

    /// An owner no other test, and no running app, can carry.
    fn test_owner(name: &str) -> String {
        format!("test-{name}-{}", std::process::id())
    }

    /// Starts a shell that keeps a child of its own running, the shape of a
    /// CLI started through a batch shim, and leaves both running.
    fn start_marked_tree(owner: &str) -> tokio::process::Child {
        let mut shell = if cfg!(target_os = "windows") {
            let mut shell = Command::new("cmd");
            shell.args(["/C", "ping -n 60 127.0.0.1"]);
            shell
        } else {
            let mut shell = Command::new("sh");
            shell.args(["-c", "sleep 60; true"]);
            shell
        };
        mark_for(&mut shell, owner);
        shell
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .expect("the shell should have started")
    }

    /// Looks until `done` holds, for as long as starting or ending may take.
    async fn marked_until(owner: &str, done: impl Fn(&[Pid]) -> bool) -> Vec<Pid> {
        let mut system = System::new();
        let mut marked = Vec::new();
        for _ in 0..50 {
            marked = marked_by(&mut system, owner);
            if done(&marked) {
                break;
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
        marked
    }

    #[tokio::test]
    async fn the_cli_and_what_it_started_are_ended() {
        let owner = test_owner("tree");
        let mut shell = start_marked_tree(&owner);
        let started = marked_until(&owner, |marked| marked.len() >= 2).await;
        assert!(
            started.len() >= 2,
            "the shell and its child were not both found: {started:?}"
        );

        end_marked_by(&owner);

        let left = marked_until(&owner, <[Pid]>::is_empty).await;
        assert!(left.is_empty(), "these outlived the app: {left:?}");
        let status = shell.wait().await.expect("the shell should have been waited on");
        assert!(
            !status.success(),
            "the shell ran to its end instead of being ended"
        );
    }

    #[tokio::test]
    async fn another_owner_s_processes_are_left_running() {
        let owner = test_owner("other");
        let mut shell = start_marked_tree(&owner);
        let started = marked_until(&owner, |marked| marked.len() >= 2).await;
        assert!(!started.is_empty(), "the shell was not started");

        end_marked_by(&format!("{owner}0"));

        let mut system = System::new();
        let still = marked_by(&mut system, &owner);
        assert!(
            started.iter().all(|pid| still.contains(pid)),
            "another owner's processes were ended: {started:?} -> {still:?}"
        );
        end_marked_by(&owner);
        shell.wait().await.expect("the shell should have been waited on");
    }
}
