//! Puts back a CLI session that the CLI itself has deleted, from the
//! conversation Aime kept.
//!
//! Claude Code deletes a session's transcript once it has been idle for
//! `cleanupPeriodDays` (30 by default). `--resume` then fails at once - "No
//! conversation found with session ID" on stderr, an `error_during_execution`
//! result with no reason in it - and so does every later turn of that chat.
//! Aime still holds what was said, so the transcript is written again under the
//! same id before the turn resumes it.
//!
//! Measured on 2.1.332: a transcript of `user` and `assistant` lines carrying
//! only `type`, `uuid`, `parentUuid`, `sessionId`, `cwd` and `message` resumes,
//! and the AI answers from what is in it. Tool calls are not put back - Aime
//! keeps a one-line summary of each, not its result - so the AI rereads what it
//! needs. Other CLIs keep their sessions in formats not rebuilt here.

use super::ran_on::{claude_projects_dir, claude_session_file, is_session_id};
use serde::Deserialize;
use serde_json::{json, Value};
use std::fs;
use std::io;
use std::path::Path;

/// One message of a chat, reduced to what was said in it.
#[derive(Deserialize)]
pub struct SpokenMessage {
    role: Speaker,
    text: String,
}

#[derive(Clone, Copy, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
enum Speaker {
    User,
    Assistant,
}

/// A question that got an answer.
struct Exchange<'a> {
    question: &'a str,
    answer: &'a str,
}

/// Writes the session's transcript back when its CLI no longer has it.
/// True when a transcript was written; false when there was nothing to do.
#[tauri::command]
pub async fn ai_restore_session(
    provider_id: String,
    session_id: String,
    cwd: String,
    messages: Vec<SpokenMessage>,
) -> Result<bool, String> {
    if provider_id != "claude" {
        return Ok(false);
    }
    if !is_session_id(&session_id) {
        return Err(format!("not a session id: {session_id}"));
    }
    tauri::async_runtime::spawn_blocking(move || {
        restore_claude(&claude_projects_dir(), &session_id, &cwd, &messages)
            .map_err(|e| format!("could not restore session {session_id}: {e}"))
    })
    .await
    .map_err(|e| e.to_string())?
}

fn restore_claude(
    projects: &Path,
    session_id: &str,
    cwd: &str,
    messages: &[SpokenMessage],
) -> io::Result<bool> {
    if claude_session_file(projects, session_id)?.is_some() {
        return Ok(false);
    }
    let exchanges = answered_exchanges(messages);
    if exchanges.is_empty() {
        return Ok(false);
    }
    let folder = projects.join(project_folder_name(cwd));
    fs::create_dir_all(&folder)?;
    fs::write(
        folder.join(format!("{session_id}.jsonl")),
        transcript(session_id, cwd, &exchanges),
    )?;
    Ok(true)
}

/// Claude Code's spelling of a working directory as a folder name: every
/// character other than an ASCII letter or digit becomes `-`.
fn project_folder_name(cwd: &str) -> String {
    cwd.chars()
        .map(|c| if c.is_ascii_alphanumeric() { c } else { '-' })
        .collect()
}

/// Each question with its answer. One left unanswered - the failed turns of
/// a lost session among them - is dropped: it is asked again in the turn
/// being sent.
fn answered_exchanges(messages: &[SpokenMessage]) -> Vec<Exchange<'_>> {
    messages
        .windows(2)
        .filter_map(|pair| match pair {
            [asked, answered]
                if asked.role == Speaker::User
                    && answered.role == Speaker::Assistant
                    && !asked.text.trim().is_empty()
                    && !answered.text.trim().is_empty() =>
            {
                Some(Exchange {
                    question: &asked.text,
                    answer: &answered.text,
                })
            }
            _ => None,
        })
        .collect()
}

/// The transcript as JSON lines, each one the child of the line before it.
fn transcript(session_id: &str, cwd: &str, exchanges: &[Exchange<'_>]) -> String {
    let mut lines = String::new();
    let mut parent: Option<String> = None;
    for (index, exchange) in exchanges.iter().enumerate() {
        let asked = line_id(2 * index);
        let answered = line_id(2 * index + 1);
        let content = [
            (&asked, "user", Value::from(exchange.question)),
            (
                &answered,
                "assistant",
                json!([{ "type": "text", "text": exchange.answer }]),
            ),
        ];
        for (id, role, content) in content {
            let line = json!({
                "type": role,
                "uuid": id,
                "parentUuid": parent,
                "sessionId": session_id,
                "cwd": cwd,
                "message": { "role": role, "content": content },
            });
            lines.push_str(&line.to_string());
            lines.push('\n');
            parent = Some(id.clone());
        }
    }
    lines
}

/// Line ids need only be unique within the file - the CLI follows the chain
/// by `parentUuid` - so they are numbered, in the shape of a UUID.
fn line_id(number: usize) -> String {
    format!("00000000-0000-4000-8000-{number:012x}")
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;

    const SESSION: &str = "509acf17-6832-446d-8622-36582d222df9";
    const CWD: &str = r"C:\work\Shop";

    /// A folder of its own under the system's temp folder, gone when the test ends.
    struct Scratch(PathBuf);

    impl Scratch {
        fn new(name: &str) -> Self {
            let path = std::env::temp_dir().join(format!("aime-restore-{name}-{}", std::process::id()));
            fs::create_dir_all(&path).expect("scratch folder");
            Self(path)
        }
    }

    impl Drop for Scratch {
        fn drop(&mut self) {
            // A folder left behind is litter, not a failure of the test.
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    fn said(role: Speaker, text: &str) -> SpokenMessage {
        SpokenMessage {
            role,
            text: text.into(),
        }
    }

    fn chat() -> Vec<SpokenMessage> {
        vec![
            said(Speaker::User, "What is this project?"),
            said(Speaker::Assistant, "A shop."),
            said(Speaker::User, "Check the build"),
            said(Speaker::Assistant, ""),
            said(Speaker::User, "Continue"),
            said(Speaker::Assistant, ""),
        ]
    }

    #[test]
    fn the_folder_is_the_working_directory_with_every_separator_a_dash() {
        assert_eq!(
            project_folder_name(r"C:\Projects\IODM-Shop"),
            "C--Projects-IODM-Shop"
        );
        assert_eq!(project_folder_name("/home/jane/my.app"), "-home-jane-my-app");
    }

    #[test]
    fn only_answered_questions_are_kept() {
        let messages = chat();
        let exchanges = answered_exchanges(&messages);
        assert_eq!(exchanges.len(), 1);
        assert_eq!(exchanges[0].question, "What is this project?");
        assert_eq!(exchanges[0].answer, "A shop.");
    }

    #[test]
    fn each_line_answers_the_one_before_it() {
        let messages = [
            said(Speaker::User, "one"),
            said(Speaker::Assistant, "two"),
            said(Speaker::User, "three"),
            said(Speaker::Assistant, "four"),
        ];
        let lines: Vec<Value> = transcript(SESSION, CWD, &answered_exchanges(&messages))
            .lines()
            .map(|line| serde_json::from_str(line).expect("json line"))
            .collect();
        assert_eq!(lines.len(), 4);
        assert_eq!(lines[0]["parentUuid"], Value::Null);
        for pair in lines.windows(2) {
            assert_eq!(pair[1]["parentUuid"], pair[0]["uuid"]);
        }
        assert_eq!(lines[2]["message"]["content"], "three");
        assert_eq!(lines[3]["message"]["content"][0]["text"], "four");
        assert!(lines
            .iter()
            .all(|line| line["sessionId"] == SESSION && line["cwd"] == CWD));
    }

    #[test]
    fn a_lost_session_is_written_back_under_its_working_directory() {
        let projects = Scratch::new("lost");
        assert!(restore_claude(&projects.0, SESSION, CWD, &chat()).expect("restore"));
        let written = projects.0.join("C--work-Shop").join(format!("{SESSION}.jsonl"));
        assert_eq!(
            fs::read_to_string(written).expect("transcript").lines().count(),
            2
        );
    }

    #[test]
    fn a_session_the_cli_still_has_is_left_alone() {
        let projects = Scratch::new("kept");
        let folder = projects.0.join("C--elsewhere");
        fs::create_dir_all(&folder).expect("folder");
        fs::write(folder.join(format!("{SESSION}.jsonl")), "original").expect("transcript");
        assert!(!restore_claude(&projects.0, SESSION, CWD, &chat()).expect("restore"));
        assert!(!projects.0.join("C--work-Shop").exists());
    }

    #[test]
    fn a_chat_with_no_answer_writes_nothing() {
        let projects = Scratch::new("empty");
        let unanswered = [said(Speaker::User, "hello"), said(Speaker::Assistant, "")];
        assert!(!restore_claude(&projects.0, SESSION, CWD, &unanswered).expect("restore"));
        assert!(fs::read_dir(&projects.0).expect("folder").next().is_none());
    }
}
