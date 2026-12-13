//! What an AI turn leaves running once its CLI has exited.
//!
//! An agent that starts a job and ends its turn without waiting for it - a
//! test suite under `nohup … &`, a build through `Start-Process` - says it will
//! report back when the job is done, and then nothing is left to do so. The job
//! cannot be found through its ancestry either: the shell that started it has
//! exited, so it is an orphan, re-parented on Unix and pointing at a parent
//! that no longer exists on Windows (measured with Codex 0.146 running
//! `Start-Process ping`). Nor is it in a process group Aime gave the CLI: Codex
//! starts every command in a session of its own (`setsid`, Codex 0.146
//! `utils/pty/src/process_group.rs`).
//!
//! What every one of them keeps is the environment it inherited. A turn's CLI
//! starts with `AIME_TURN` set to the turn's run id, and whatever is still
//! alive carrying it once the CLI has exited is what the turn left running.
//! Aime follows those processes until the last one ends, so that the AI can be
//! told, and Stop ends them along with the turn.
//!
//! The CLI does not always exit once it has answered: it stays for as long as
//! a task it tracks (a `Monitor`, a dev server) runs. A job the AI detached in
//! the meantime is then no one's to watch, so following starts at the answer
//! and, while the CLI lives, counts only what is not its own - a process whose
//! ancestry does not lead back to the CLI.

use super::ProviderState;
use serde::Serialize;
use std::collections::HashSet;
use std::ffi::OsString;
use std::sync::Mutex;
use std::time::Duration;
use sysinfo::{Pid, Process, ProcessRefreshKind, ProcessesToUpdate, System, UpdateKind};
use tauri::{AppHandle, Emitter, Manager};
use tokio::process::Command;

/// The variable that marks every process a turn starts.
const TURN_MARK: &str = "AIME_TURN";

/// How often a followed turn is looked at again. The first look waits this
/// long too, so the helpers a CLI tears down as it exits are not taken for
/// work it left behind.
const FOLLOW_INTERVAL: Duration = Duration::from_secs(2);

/// The window every console program on Windows is given. It lives exactly as
/// long as the program it serves, and is nothing the AI started.
const CONSOLE_HOST: &str = "conhost.exe";

/// How many parents are followed up from a process before its ancestry is
/// given up on: far more than any real process tree is deep, and a bound for a
/// parent id that was reused into a loop.
const MAX_ANCESTRY: usize = 64;

/// A process a turn left running, as the panel names it.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct LeftProcess {
    pub pid: u32,
    pub name: String,
}

#[derive(Clone, Serialize)]
struct LeftRunningPayload {
    run_id: String,
    /// Empty once the last of them has ended.
    processes: Vec<LeftProcess>,
}

/// The turns whose leftovers are being followed, by run id.
#[derive(Default)]
pub struct Followed(Mutex<HashSet<String>>);

impl Followed {
    /// A poisoned lock still holds valid data - recover it instead of panicking.
    fn runs(&self) -> std::sync::MutexGuard<'_, HashSet<String>> {
        self.0.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    /// Whether this call began following the turn: false when it already is followed.
    fn start(&self, run_id: &str) -> bool {
        self.runs().insert(run_id.to_owned())
    }

    fn contains(&self, run_id: &str) -> bool {
        self.runs().contains(run_id)
    }

    /// Stops following a turn; what it left running runs on.
    pub(crate) fn stop(&self, run_id: &str) {
        self.runs().remove(run_id);
    }
}

/// Marks a turn's CLI, and through it everything the CLI starts.
pub(crate) fn mark(command: &mut Command, run_id: &str) {
    command.env(TURN_MARK, run_id);
}

/// Whether `process` descends from `cli` - what the CLI itself started and
/// still tracks. A parent that has exited is not in the process table, which
/// ends the walk: what an exited shell started is nobody's descendant.
fn descends_from(system: &System, process: &Process, cli: Pid) -> bool {
    let mut parent = process.parent();
    for _ in 0..MAX_ANCESTRY {
        let Some(pid) = parent else {
            return false;
        };
        if pid == cli {
            return true;
        }
        parent = system.process(pid).and_then(Process::parent);
    }
    false
}

/// The processes alive now that carry the turn's mark, in pid order so that
/// two looks at an unchanged set compare equal. With `cli` given, that process
/// and what descends from it while it lives are left out: they are the CLI's own.
///
/// `system` is kept between looks by a caller that looks repeatedly: each
/// process's environment is read once, when it is first seen, and only the
/// list of processes is taken again.
fn look(system: &mut System, run_id: &str, cli: Option<Pid>) -> Vec<LeftProcess> {
    system.refresh_processes_specifics(
        ProcessesToUpdate::All,
        true,
        ProcessRefreshKind::nothing().with_environ(UpdateKind::OnlyIfNotSet),
    );
    let mark = OsString::from(format!("{TURN_MARK}={run_id}"));
    let cli = cli.filter(|pid| system.process(*pid).is_some());
    let mut left: Vec<LeftProcess> = system
        .processes()
        .iter()
        .filter(|(_, process)| process.environ().contains(&mark))
        .filter(|(pid, process)| cli.is_none_or(|cli| **pid != cli && !descends_from(system, process, cli)))
        .map(|(pid, process)| LeftProcess {
            pid: pid.as_u32(),
            name: process.name().to_string_lossy().into_owned(),
        })
        .filter(|process| !process.name.eq_ignore_ascii_case(CONSOLE_HOST))
        .collect();
    left.sort_by_key(|process| process.pid);
    left
}

/// What one look found, and whether the CLI was still running during it.
struct Sighting {
    left: Vec<LeftProcess>,
    cli_alive: bool,
}

/// `look`, off the async runtime: reading every process's environment is
/// blocking work.
async fn look_off_runtime(
    system: System,
    run_id: &str,
    cli: Option<Pid>,
) -> Result<(System, Sighting), String> {
    let looking = {
        let run_id = run_id.to_owned();
        tokio::task::spawn_blocking(move || {
            let mut system = system;
            let left = look(&mut system, &run_id, cli);
            let cli_alive = cli.is_some_and(|pid| system.process(pid).is_some());
            (system, Sighting { left, cli_alive })
        })
    };
    looking
        .await
        .map_err(|err| format!("could not look for what turn {run_id} left running: {err}"))
}

/// Follows what a turn left running until the last of it ends and the CLI is
/// gone, or until the frontend stops following (`ai_unfollow`). Each change is
/// told as `ai:left-running`, the end as an empty list; a turn that left
/// nothing behind is not mentioned at all.
///
/// A CLI that is still running (`cli`) is watched along with its leftovers: a
/// job may be left at any time before it exits, so the end of one is not the
/// end of following.
pub(crate) async fn follow(app: &AppHandle, run_id: &str, cli: Option<u32>) {
    let Some(state) = app.try_state::<ProviderState>() else {
        return;
    };
    if !state.followed.start(run_id) {
        return;
    }
    let cli = cli.map(Pid::from_u32);
    let mut system = System::new();
    let mut told: Vec<LeftProcess> = Vec::new();
    let mut cli_was_alive = false;
    loop {
        tokio::time::sleep(FOLLOW_INTERVAL).await;
        if !state.followed.contains(run_id) {
            return;
        }
        let Sighting { left, cli_alive } = match look_off_runtime(system, run_id, cli).await {
            Ok((kept, sighting)) => {
                system = kept;
                sighting
            }
            Err(err) => {
                eprintln!("[left_running] {err}");
                break;
            }
        };
        // The look in which the CLI is found gone still sees the helpers it is
        // tearing down; the next one, an interval later, sees what stayed.
        let just_exited = cli_was_alive && !cli_alive;
        cli_was_alive = cli_alive;
        if just_exited {
            continue;
        }
        if left != told {
            let payload = LeftRunningPayload {
                run_id: run_id.to_owned(),
                processes: left.clone(),
            };
            if let Err(err) = app.emit("ai:left-running", payload) {
                eprintln!("[left_running] could not tell what turn {run_id} left running: {err}");
            }
        }
        if left.is_empty() && !cli_alive {
            break;
        }
        told = left;
    }
    state.followed.stop(run_id);
}

/// Ends whatever carries the turn's mark: the part of Stop that ending the
/// CLI's process tree cannot reach, an orphan being outside it.
pub(crate) async fn end(run_id: &str) {
    let ending = {
        let run_id = run_id.to_owned();
        tokio::task::spawn_blocking(move || end_now(&run_id))
    };
    if let Err(err) = ending.await {
        eprintln!("[left_running] could not end what turn {run_id} left running: {err}");
    }
}

fn end_now(run_id: &str) {
    let mut system = System::new();
    for left in look(&mut system, run_id, None) {
        let ended = system
            .process(Pid::from_u32(left.pid))
            .is_some_and(|process| process.kill());
        // Not ended can also mean it ended on its own a moment ago.
        if !ended {
            eprintln!("[left_running] {} ({}) was not ended", left.name, left.pid);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::process::Stdio;

    /// A run id no other test, and no real turn, can carry.
    fn test_run(name: &str) -> String {
        format!("test-{name}-{}", std::process::id())
    }

    /// Starts `script` through the shell the way an agent's command runs, and
    /// waits for the shell to exit.
    async fn run_marked(run_id: &str, script: &str) {
        #[cfg(target_os = "windows")]
        let mut shell = {
            let mut shell = Command::new("powershell");
            shell.args(["-NoProfile", "-Command", script]);
            shell
        };
        #[cfg(not(target_os = "windows"))]
        let mut shell = {
            let mut shell = Command::new("sh");
            shell.args(["-c", script]);
            shell
        };
        mark(&mut shell, run_id);
        let status = shell
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
            .await
            .expect("the shell should have run");
        assert!(status.success(), "the shell failed: {status}");
    }

    /// A job started in the background, and the name it runs under.
    fn background_job() -> (&'static str, &'static str) {
        if cfg!(target_os = "windows") {
            (
                "Start-Process -WindowStyle Hidden -FilePath ping.exe -ArgumentList '-n','60','127.0.0.1'",
                "PING.EXE",
            )
        } else {
            ("sleep 60 >/dev/null 2>&1 &", "sleep")
        }
    }

    /// Looks until `done` holds, for as long as an ending process may take.
    async fn look_until(run_id: &str, done: impl Fn(&[LeftProcess]) -> bool) -> Vec<LeftProcess> {
        let mut system = System::new();
        let mut left = Vec::new();
        for _ in 0..50 {
            left = look(&mut system, run_id, None);
            if done(&left) {
                break;
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
        left
    }

    #[tokio::test]
    async fn an_orphan_the_turn_left_running_is_found_and_stop_ends_it() {
        let run_id = test_run("orphan");
        let (script, name) = background_job();
        run_marked(&run_id, script).await;

        let left = look_until(&run_id, |left| !left.is_empty()).await;
        assert!(
            left.iter().any(|process| process.name.eq_ignore_ascii_case(name)),
            "the job its shell left behind was not found: {left:?}"
        );
        assert!(
            left.iter()
                .all(|process| !process.name.eq_ignore_ascii_case(CONSOLE_HOST)),
            "a console host is not something the turn started: {left:?}"
        );

        end(&run_id).await;
        let left = look_until(&run_id, <[LeftProcess]>::is_empty).await;
        assert!(left.is_empty(), "Stop left these running: {left:?}");
    }

    #[tokio::test]
    async fn a_turn_whose_commands_all_finished_left_nothing_running() {
        let run_id = test_run("finished");
        run_marked(&run_id, "echo done").await;
        let mut system = System::new();
        assert_eq!(look(&mut system, &run_id, None), Vec::new());
    }

    #[tokio::test]
    async fn another_turn_s_leftovers_are_not_this_one_s() {
        let run_id = test_run("other");
        let (script, _) = background_job();
        run_marked(&run_id, script).await;
        let left = look_until(&run_id, |left| !left.is_empty()).await;
        assert!(!left.is_empty(), "the job was not started");

        let mut system = System::new();
        assert_eq!(look(&mut system, &format!("{run_id}0"), None), Vec::new());
        end(&run_id).await;
    }

    /// A stand-in for the CLI: a marked process that stays alive with a marked child of its own.
    fn start_cli_with_child(run_id: &str) -> tokio::process::Child {
        #[cfg(target_os = "windows")]
        let mut cli = {
            let mut cli = Command::new("powershell");
            cli.args(["-NoProfile", "-Command", "ping.exe -n 60 127.0.0.1 > $null"]);
            cli
        };
        #[cfg(not(target_os = "windows"))]
        let mut cli = {
            let mut cli = Command::new("sh");
            // The trailing command keeps the shell from replacing itself with `sleep`.
            cli.args(["-c", "sleep 60; true"]);
            cli
        };
        mark(&mut cli, run_id);
        cli.stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .kill_on_drop(true)
            .spawn()
            .expect("the stand-in CLI should have started")
    }

    #[tokio::test]
    async fn while_the_cli_lives_only_what_is_not_its_own_is_left_behind() {
        let run_id = test_run("beside");
        let mut cli = start_cli_with_child(&run_id);
        let cli_pid = Pid::from_u32(cli.id().expect("the stand-in CLI has a pid"));
        let own = look_until(&run_id, |left| left.len() >= 2).await;
        assert!(
            own.len() >= 2,
            "the stand-in CLI and its child were not found: {own:?}"
        );

        let (script, _) = background_job();
        run_marked(&run_id, script).await;
        let all = look_until(&run_id, |left| left.len() > own.len()).await;
        let orphan: Vec<u32> = all
            .iter()
            .map(|process| process.pid)
            .filter(|pid| own.iter().all(|process| process.pid != *pid))
            .collect();
        assert_eq!(
            orphan.len(),
            1,
            "the job its shell left behind was not found: {all:?}"
        );

        let mut system = System::new();
        let beside: Vec<u32> = look(&mut system, &run_id, Some(cli_pid))
            .iter()
            .map(|process| process.pid)
            .collect();
        assert_eq!(beside, orphan, "only the orphan is not the CLI's own");

        cli.kill().await.expect("the stand-in CLI should have ended");
        end(&run_id).await;
    }

    #[tokio::test]
    async fn once_the_cli_has_exited_everything_it_left_counts() {
        let run_id = test_run("exited");
        let mut cli = start_cli_with_child(&run_id);
        let cli_pid = Pid::from_u32(cli.id().expect("the stand-in CLI has a pid"));
        let own = look_until(&run_id, |left| left.len() >= 2).await;
        assert!(
            own.len() >= 2,
            "the stand-in CLI and its child were not found: {own:?}"
        );

        cli.kill().await.expect("the stand-in CLI should have ended");
        let mut system = System::new();
        let left = look(&mut system, &run_id, Some(cli_pid));
        assert!(
            !left.is_empty(),
            "the child of an exited CLI was taken for the CLI's own"
        );
        end(&run_id).await;
    }
}
