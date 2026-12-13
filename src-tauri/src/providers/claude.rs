use std::ffi::OsStr;

use serde_json::{json, Value};

use super::adapter::{
    explicit, Adapter, ApiKeyRoute, Invocation, Permission, ToolSet, TurnRequest, MEMORY_PROMPT,
};
use crate::mcp::{tokenize_command, McpServer, McpServerSpec};

/// Adapter for the Claude Code CLI (headless mode), verified against 2.1.220.
pub struct ClaudeAdapter;

pub const COMMAND: &str = "claude";

/// The variable the CLI reads a key from, and the exact string it echoes back
/// in `claude auth status` when it has picked one up.
const API_KEY_VARIABLE: &str = "ANTHROPIC_API_KEY";

/// Where Claude Code keeps its login on Windows and Linux, inside its own
/// folder. macOS keeps it in the keychain, which leaves no file to look at.
const CREDENTIALS_FILE: &str = ".credentials.json";

/// One-shot calls (commit messages, ghost text, conflict merges) ask for one
/// answer and can touch nothing, so the agent persona is dead weight in every
/// request.
const ONESHOT_SYSTEM_PROMPT: &str = "You are a precise assistant inside a code editor. \
Answer exactly what is asked, with no preamble, no explanation and no markdown fences.";

/// The tools a files-only turn keeps: reading, searching and editing the
/// project. Measured with `-p --permission-mode plan --tools
/// Read,Glob,Grep`: the CLI answered that Bash "was not available" - the tool is
/// gone, not merely refused - where plan mode alone had run the command.
const FILE_TOOLS: &str = "Read,Glob,Grep,Edit,Write";

/// A read-only files turn has no writing tool at all. Plan mode alone lets
/// `Write` put the CLI's own plan file under `~/.claude/plans` (seen in a
/// real deploy survey); without the tool there is nothing
/// to write it with.
const READ_TOOLS: &str = "Read,Glob,Grep";

/// A message written during a turn reaches the AI only between its tool calls,
/// so a long command in the foreground keeps it waiting until the command ends.
/// Measured on 2.1.316 (Sonnet, a 60-second command, a message written 10 s in):
/// read after 54.8 s without this, after 1.1 s with it - the AI started the
/// command in the background and still reported its output when it finished.
///
/// Backgrounding alone did not keep the user's messages flowing: an AI
/// following a long test run started it with `nohup … &` and then waited on it
/// with `for i in $(seq 1 11); do sleep 10; done`, call after call, for hours -
/// every message sat behind each loop. Hence the rules on waiting and on
/// detaching: a detached job is one the CLI cannot report the end of.
const STEERING_PROMPT: &str = "The user can write to you while you work, but a message reaches you only \
between your tool calls - a command that runs for minutes keeps it waiting all that time. Start any command \
that may take longer than about 20 seconds - a build, a test suite, a server, a batch job - with \
run_in_background, never with nohup, a trailing ampersand or Start-Process: those detach it, and you would not be \
told when it ends. Never wait for background work with sleep or a polling loop. To follow a job, watch \
its output with Monitor or end your turn: you are told when it finishes and when the watch reports, and \
you answer then. A message the user writes meanwhile is read at once: answer it before going back to the \
task.";

/// What the prompt above asks, enforced: a foreground command of the main
/// agent still running after this long is moved to the background, where it
/// runs on and reports its end, and the messages waiting are read at once.
/// The AI does not always foresee how long a command takes - real turns on a
/// large repository spent up to 8 minutes in a foreground lint while the user's
/// messages waited. Measured on 2.1.332 (Haiku, a 45-second command, a message
/// written 12 s in): read after 50 s without the variable; with it the command
/// was moved at 10 s and the message read at once. 20 s is the bound the
/// prompt names; the CLI itself takes no less than 2 s.
const AUTO_BACKGROUND_VARIABLE: &str = "CLAUDE_CODE_AUTO_BACKGROUND_TIMEOUT_MS";
const AUTO_BACKGROUND_AFTER_MS: u64 = 20_000;

/// How long the conversation stays in the prompt cache between two calls.
/// The CLI keeps it an hour when signed in to a subscription but five minutes
/// on an API key, and a person reading an answer before writing the next
/// message is often away longer than that - each such message then wrote the
/// whole conversation to the cache again. Measured on a real chat on 2.1.332
/// (Opus, 300k-970k tokens of context, API key): 13.4M tokens written to the
/// 5-minute cache in one day, most of them after pauses of 6-11 minutes.
/// Replayed with an hour, the same calls cost 26% less that day and 14% less
/// the next, output included; what the model is sent does not change. The
/// variable governs the main conversation only, where those pauses happen.
const PROMPT_CACHE_TTL_VARIABLE: &str = "CLAUDE_CODE_PROMPT_CACHE_TTL";
const PROMPT_CACHE_TTL: &str = "1h";

/// Where the CLI summarises a conversation to make room. Read from the 2.1.336
/// binary and confirmed with `/autocompact`: the variable outranks the
/// `autoCompactWindow` of a model in `settings.json`, so it governs the
/// conversations Aime starts and leaves a `claude` typed in a terminal on its
/// own settings. A conversation that is allowed to grow to the model's full
/// window is resent to the model on every turn, so most of what it costs is
/// the history; 400k keeps a long chat well clear of that while leaving room
/// above the ~215k a conversation carries on its first turn after a compaction,
/// which a lower window would compact again at once. A window the user
/// exported themselves is theirs, and is not replaced.
const AUTO_COMPACT_VARIABLE: &str = "CLAUDE_CODE_AUTO_COMPACT_WINDOW";
const AUTO_COMPACT_WINDOW: &str = "400k";

/// The window Aime sets for a chat turn: none when the environment Aime runs
/// in already names one.
fn auto_compact_window(inherited: Option<&OsStr>) -> Option<&'static str> {
    inherited.is_none().then_some(AUTO_COMPACT_WINDOW)
}

/// Everything Aime adds to the CLI's own system prompt for a chat turn, as one
/// line with no double quotes: a CLI installed as a `.cmd` shim is run through
/// `cmd /C` on Windows, which splits an argument at a double quote and ends the
/// whole command line at a line break - everything after it, `--resume`
/// included, would never reach the CLI.
fn appended_system_prompt() -> String {
    format!("{MEMORY_PROMPT} {STEERING_PROMPT}")
}

/// `-p` combined with `--output-format stream-json` requires `--verbose`.
/// The permission level maps onto `--permission-mode` (choices verified
/// against 2.1.220): full bypass (headless-verified with
/// `permission_denials: []`), auto-accepted edits, or plan mode, which
/// researches and answers without touching the working tree - but still runs
/// commands, which is what `tools` is for.
///
/// The prompt goes in as a stream-json user message rather than plain text,
/// so that more can follow it while the turn runs (measured on 2.1.307):
/// a message written to stdin during a tool call is taken up
/// right after that call, inside the same turn and its one `result`; one
/// written while the answer streams becomes the next turn in the same
/// process, right after the `result`, with no restart. `--replay-user-messages`
/// echoes each message on stdout at the moment it is taken up - the only
/// reliable sign that it was read, which is what the chat shows.
pub fn build_args(
    session_id: Option<&str>,
    model: Option<&str>,
    effort: Option<&str>,
    permission: Permission,
    tools: ToolSet,
) -> Vec<String> {
    let permission_mode = match permission {
        Permission::Full => "bypassPermissions",
        Permission::Edits => "acceptEdits",
        Permission::ReadOnly => "plan",
    };
    // `-p` with no prompt argument makes the CLI read it from stdin.
    let mut args: Vec<String> = vec![
        "-p".into(),
        "--input-format".into(),
        "stream-json".into(),
        "--replay-user-messages".into(),
        "--output-format".into(),
        "stream-json".into(),
        "--include-partial-messages".into(),
        "--verbose".into(),
        "--permission-mode".into(),
        permission_mode.into(),
        "--append-system-prompt".into(),
        appended_system_prompt(),
    ];
    if tools == ToolSet::FilesOnly {
        args.push("--tools".into());
        args.push(
            if permission == Permission::ReadOnly {
                READ_TOOLS
            } else {
                FILE_TOOLS
            }
            .into(),
        );
    }
    if let Some(model) = explicit(model) {
        args.push("--model".into());
        args.push(model.into());
    }
    if let Some(effort) = explicit(effort) {
        args.push("--effort".into());
        args.push(effort.into());
    }
    if let Some(id) = session_id {
        args.push("--resume".into());
        args.push(id.into());
    }
    args
}

/// One user message in the CLI's stream-json input, as one line.
fn user_message_line(text: &str) -> String {
    let message = json!({ "type": "user", "message": { "role": "user", "content": text } });
    format!("{message}\n")
}

/// A user message carrying its own id: the CLI echoes the id back when the
/// AI reads it, and takes the message back by it until then.
fn identified_user_message_line(text: &str, id: &str) -> String {
    let message = json!({ "type": "user", "uuid": id, "message": { "role": "user", "content": text } });
    format!("{message}\n")
}

/// Takes back a message the AI has not read yet (`cancel_async_message`,
/// measured on 2.1.310: `{"cancelled":true}` while it waits, and the AI never
/// sees it; `{"cancelled":false}` once it has been read). The request is
/// named after the message, so the answer says which one it was about.
fn withdrawal_line(id: &str) -> String {
    control_request_line(
        id,
        json!({ "subtype": "cancel_async_message", "message_uuid": id }),
    )
}

/// Control requests that switch a running process are named with this prefix,
/// which is how `lib/claudeParser.ts` tells their answers from a withdrawal's.
const SWITCH_REQUEST_PREFIX: &str = "aime-switch-";

/// One control request on the CLI's stdin, as one line.
fn control_request_line(request_id: &str, request: Value) -> String {
    let line = json!({ "type": "control_request", "request_id": request_id, "request": request });
    format!("{line}\n")
}

/// Moves a running process to `model` and `effort`, effective from its next
/// request (measured on 2.1.327: `set_model` answers with the resolved model
/// and the next answer runs on it; `apply_flag_settings` with `effortLevel` is
/// what `get_settings` then reports as applied). `null` restores the CLI's
/// default - for the effort that is the model's built-in one, not the
/// `effortLevel` of the user's settings, so the caller names Auto's effort.
fn switch_request_lines(model: Option<&str>, effort: Option<&str>) -> Vec<String> {
    vec![
        control_request_line(
            &format!("{SWITCH_REQUEST_PREFIX}model"),
            json!({ "subtype": "set_model", "model": model }),
        ),
        control_request_line(
            &format!("{SWITCH_REQUEST_PREFIX}effort"),
            json!({ "subtype": "apply_flag_settings", "settings": { "effortLevel": effort } }),
        ),
    ]
}

/// `claude mcp list` prints `<name>: <target> - <status>` per server, after a
/// health-check header. Anything that does not carry a `name:` is a header or
/// a hint, and is skipped rather than guessed at.
fn parse_mcp_list(stdout: &str) -> Vec<McpServer> {
    stdout
        .lines()
        .filter_map(|line| {
            let (name, rest) = line.trim().split_once(": ")?;
            if name.is_empty() || rest.is_empty() {
                return None;
            }
            // The status is the last " - " group; a command may contain others.
            let (target, status) = rest.rsplit_once(" - ").unwrap_or((rest, ""));
            Some(McpServer {
                name: name.to_string(),
                target: target.trim().to_string(),
                status: status.trim().to_string(),
            })
        })
        .collect()
}

impl Adapter for ClaudeAdapter {
    fn command(&self) -> &str {
        COMMAND
    }

    fn chat_invocation(&self, req: &TurnRequest<'_>) -> Invocation {
        let mut args = build_args(req.session_id, req.model, req.effort, req.permission, req.tools);
        if let Some(schema) = &req.schema {
            args.push("--json-schema".into());
            args.push(schema.json.into());
        }
        let invocation = Invocation::conversing(args, user_message_line(req.prompt))
            .with_env(AUTO_BACKGROUND_VARIABLE, AUTO_BACKGROUND_AFTER_MS.to_string())
            .with_env(PROMPT_CACHE_TTL_VARIABLE, PROMPT_CACHE_TTL);
        match auto_compact_window(std::env::var_os(AUTO_COMPACT_VARIABLE).as_deref()) {
            Some(window) => invocation.with_env(AUTO_COMPACT_VARIABLE, window),
            None => invocation,
        }
    }

    fn steer_line(&self, text: &str, id: &str) -> Option<String> {
        Some(identified_user_message_line(text, id))
    }

    fn withdraw_line(&self, id: &str) -> Option<String> {
        Some(withdrawal_line(id))
    }

    fn switch_lines(&self, model: Option<&str>, effort: Option<&str>) -> Vec<String> {
        switch_request_lines(explicit(model), explicit(effort))
    }

    /// Each answer ends in a `result` line; a message already on stdin by
    /// then still runs as the next turn (measured 2.1.307), so closing the
    /// input at the first one loses nothing.
    fn ends_turn(&self, event: &Value) -> bool {
        event.get("type").and_then(Value::as_str) == Some("result")
    }

    /// `--replay-user-messages` echoes each message as a `user` line whose
    /// content is the text; a tool's answer is a `user` line too, but carries
    /// a list of blocks.
    fn reads_message(&self, event: &Value) -> bool {
        event.get("type").and_then(Value::as_str) == Some("user")
            && event.pointer("/message/content").is_some_and(Value::is_string)
    }

    /// The answer to `cancel_async_message` (2.1.310): `cancelled` is true
    /// only when the message was still waiting.
    fn withdrew_message(&self, event: &Value) -> bool {
        event.get("type").and_then(Value::as_str) == Some("control_response")
            && event.pointer("/response/response/cancelled") == Some(&Value::Bool(true))
    }

    /// Measured on 2.1.309: a shell started with `run_in_background` is
    /// announced as `background_tasks_changed` with the full list, and an
    /// empty list when the last one ends.
    fn background_tasks(&self, event: &Value) -> Option<usize> {
        if event.get("subtype").and_then(Value::as_str) != Some("background_tasks_changed") {
            return None;
        }
        Some(event.get("tasks").and_then(Value::as_array).map_or(0, Vec::len))
    }

    /// Measured on 2.1.322: a task that ends prints `task_notification` just
    /// before the `background_tasks_changed` that drops it, and the CLI then
    /// answers the notice - a `Monitor` the AI armed is answered when its
    /// stream ends, and that answer is where it arms the next one.
    fn announces_task_end(&self, event: &Value) -> bool {
        event.get("subtype").and_then(Value::as_str) == Some("task_notification")
    }

    fn restricts_tools(&self) -> bool {
        true
    }

    fn oneshot_invocation(&self, prompt: &str, model: Option<&str>) -> Invocation {
        let mut args: Vec<String> = vec![
            "-p".into(),
            "--output-format".into(),
            "json".into(),
            "--tools".into(),
            String::new(), // no tools: fast, cheap, and side-effect free
            // Replacing the agent persona a one-shot never uses measured 40%
            // cheaper per call ($0.0085 -> $0.0045 on haiku, same answer).
            "--system-prompt".into(),
            ONESHOT_SYSTEM_PROMPT.into(),
        ];
        if let Some(model) = explicit(model) {
            args.push("--model".into());
            args.push(model.into());
        }
        Invocation::piped(args, prompt)
    }

    fn parse_oneshot(&self, stdout: &str) -> Result<String, String> {
        let parsed: Value =
            serde_json::from_str(stdout).map_err(|e| format!("Unexpected CLI output: {e}"))?;
        parsed
            .get("result")
            .and_then(Value::as_str)
            .map(|text| text.trim().to_string())
            .ok_or_else(|| "CLI returned no result".into())
    }

    fn auth_probe_args(&self) -> Option<&'static [&'static str]> {
        Some(&["auth", "status"])
    }

    /// Measured on 2.1.x: `loginExpiresAt` moves when a login is done and stays
    /// put when the CLI refreshes its token (the credentials file was rewritten
    /// three days after the login its status still dated).
    fn sign_in_marker(&self, probe_stdout: &str) -> Option<String> {
        let status: Value = serde_json::from_str(probe_stdout).ok()?;
        status.get("loginExpiresAt")?.as_str().map(str::to_owned)
    }

    fn sign_in_files(&self) -> Vec<std::path::PathBuf> {
        vec![super::ran_on::claude_home().join(CREDENTIALS_FILE)]
    }

    /// `claude auth status` exits 0 even when signed out — the JSON decides.
    fn is_signed_in(&self, exit_ok: bool, stdout: &str) -> bool {
        exit_ok
            && serde_json::from_str::<Value>(stdout)
                .ok()
                .and_then(|status| status.get("loggedIn").and_then(Value::as_bool))
                .unwrap_or(false)
    }

    /// Documented in the CLI's own help, and verified against the real binary:
    /// with this variable set, `claude -p` answers from the key — printing
    /// "ANTHROPIC_API_KEY … takes precedence over your claude.ai login".
    fn api_key_route(&self) -> Option<ApiKeyRoute> {
        Some(ApiKeyRoute::Env {
            variable: API_KEY_VARIABLE.into(),
        })
    }

    /// The CLI names the key's source in its status, which is how Aime can show
    /// that the variable it injects really did arrive (measured:
    /// `apiKeySource: "ANTHROPIC_API_KEY"` appears only when it is set).
    /// It is not a validity check — no field of this status reports that.
    fn probe_sees_api_key(&self, stdout: &str) -> Option<bool> {
        let status: Value = serde_json::from_str(stdout).ok()?;
        Some(status.get("apiKeySource").and_then(Value::as_str) == Some(API_KEY_VARIABLE))
    }

    fn login_command(&self) -> String {
        "claude auth login".into()
    }

    fn mcp_list_args(&self) -> Vec<String> {
        vec!["mcp".into(), "list".into()]
    }

    fn parse_mcp_list(&self, stdout: &str) -> Vec<McpServer> {
        parse_mcp_list(stdout)
    }

    fn mcp_add_args(&self, spec: &McpServerSpec) -> Vec<String> {
        let mut args: Vec<String> = vec!["mcp".into(), "add".into()];
        if spec.is_http() {
            args.push("--transport".into());
            args.push("http".into());
            args.push(spec.name.clone());
            args.push(spec.target.trim().into());
            return args;
        }
        args.push(spec.name.clone());
        for variable in &spec.env {
            args.push("-e".into());
            args.push(variable.clone());
        }
        args.push("--".into());
        args.extend(tokenize_command(&spec.target));
        args
    }

    fn mcp_remove_args(&self, name: &str) -> Vec<String> {
        vec!["mcp".into(), "remove".into(), name.into()]
    }

    fn mcp_login_command(&self, name: &str) -> String {
        format!("{COMMAND} mcp login {name}")
    }
}

#[cfg(test)]
mod tests {
    use std::ffi::OsStr;

    use super::{
        auto_compact_window, build_args, Adapter, ApiKeyRoute, ClaudeAdapter, McpServerSpec, Permission,
        ToolSet, TurnRequest, Value, AUTO_BACKGROUND_AFTER_MS, AUTO_BACKGROUND_VARIABLE, AUTO_COMPACT_WINDOW,
        PROMPT_CACHE_TTL, PROMPT_CACHE_TTL_VARIABLE, SWITCH_REQUEST_PREFIX,
    };

    #[test]
    fn fresh_session_has_progress_memory_but_no_resume() {
        let args = build_args(None, None, None, Permission::Full, ToolSet::Everything);
        assert!(args.contains(&"--append-system-prompt".to_string()));
        assert!(!args.contains(&"--resume".to_string()));
    }

    #[test]
    fn the_appended_prompt_keeps_memory_and_asks_for_long_commands_in_the_background() {
        let args = build_args(None, None, None, Permission::Full, ToolSet::Everything);
        let at = args
            .iter()
            .position(|a| a == "--append-system-prompt")
            .expect("--append-system-prompt present");
        let appended = &args[at + 1];
        assert!(appended.starts_with(super::MEMORY_PROMPT));
        assert!(appended.contains("run_in_background"));
        assert!(appended.contains("Monitor"));
        // It travels through `cmd /C` on Windows, where a double quote splits it,
        // a line break ends the command line and an ampersand starts another.
        assert!(!appended.contains(['"', '\n', '\r', '&']));
    }

    #[test]
    fn each_permission_level_maps_to_its_own_cli_mode() {
        let mode_of = |permission| {
            let args = build_args(None, None, None, permission, ToolSet::Everything);
            let at = args
                .iter()
                .position(|a| a == "--permission-mode")
                .expect("--permission-mode present");
            args[at + 1].clone()
        };
        assert_eq!(mode_of(Permission::Full), "bypassPermissions");
        assert_eq!(mode_of(Permission::Edits), "acceptEdits");
        assert_eq!(mode_of(Permission::ReadOnly), "plan");
    }

    #[test]
    fn a_files_only_turn_names_its_tools_and_a_full_one_does_not() {
        let cut = build_args(None, None, None, Permission::Edits, ToolSet::FilesOnly);
        let at = cut.iter().position(|a| a == "--tools").expect("--tools present");
        assert_eq!(cut[at + 1], "Read,Glob,Grep,Edit,Write");
        assert!(
            !cut[at + 1].contains("Bash"),
            "the shell is the tool being removed"
        );

        let whole = build_args(None, None, None, Permission::Edits, ToolSet::Everything);
        assert!(!whole.contains(&"--tools".to_string()));

        let reading = build_args(None, None, None, Permission::ReadOnly, ToolSet::FilesOnly);
        let at = reading
            .iter()
            .position(|a| a == "--tools")
            .expect("--tools present");
        assert_eq!(
            reading[at + 1],
            "Read,Glob,Grep",
            "nothing that writes, not even a plan file"
        );
    }

    #[test]
    fn resumed_session_appends_resume_id_last() {
        let args = build_args(Some("abc-123"), None, None, Permission::Full, ToolSet::Everything);
        let resume_at = args
            .iter()
            .position(|a| a == "--resume")
            .expect("--resume present");
        assert_eq!(args.get(resume_at + 1).map(String::as_str), Some("abc-123"));
    }

    #[test]
    fn a_chat_turn_converses_over_stream_json_input() {
        let call = ClaudeAdapter.chat_invocation(&TurnRequest {
            prompt: "fix the\nbuild",
            cwd: ".",
            session_id: None,
            model: None,
            effort: None,
            permission: Permission::Full,
            tools: ToolSet::Everything,
            schema: None,
        });
        assert!(call.keeps_input, "more messages may follow the prompt");
        assert!(
            call.env
                .contains(&(AUTO_BACKGROUND_VARIABLE, AUTO_BACKGROUND_AFTER_MS.to_string())),
            "a long foreground command must not hold the user's messages back"
        );
        assert!(
            call.env
                .contains(&(PROMPT_CACHE_TTL_VARIABLE, PROMPT_CACHE_TTL.to_string())),
            "the conversation outlives a pause in the cache"
        );
        let input_at = call
            .args
            .iter()
            .position(|a| a == "--input-format")
            .expect("--input-format present");
        assert_eq!(
            call.args.get(input_at + 1).map(String::as_str),
            Some("stream-json")
        );
        assert!(call.args.contains(&"--replay-user-messages".to_string()));
        // The prompt is one JSON line, newline and all, in the shape the CLI reads.
        let line = call.stdin.expect("prompt on stdin");
        assert!(line.ends_with('\n') && !line.trim_end().contains('\n'));
        let parsed: Value = serde_json::from_str(&line).expect("a JSON line");
        assert_eq!(parsed["type"], "user");
        assert_eq!(parsed["message"]["role"], "user");
        assert_eq!(parsed["message"]["content"], "fix the\nbuild");
    }

    #[test]
    fn a_steered_message_is_the_same_user_line_and_the_result_ends_the_turn() {
        let line = ClaudeAdapter
            .steer_line("and the tests", "4b1c")
            .expect("Claude takes messages mid-turn");
        let parsed: Value = serde_json::from_str(&line).expect("a JSON line");
        assert_eq!(parsed["message"]["content"], "and the tests");
        assert_eq!(parsed["uuid"], "4b1c");

        // Line shapes captured from 2.1.307.
        let result = serde_json::json!({ "type": "result", "subtype": "success", "num_turns": 2 });
        assert!(ClaudeAdapter.ends_turn(&result));
        let replay = serde_json::json!({ "type": "user", "message": { "role": "user", "content": "x" } });
        assert!(!ClaudeAdapter.ends_turn(&replay));
    }

    #[test]
    fn a_handed_message_is_taken_back_by_the_id_it_was_handed_with() {
        let line = ClaudeAdapter
            .withdraw_line("4b1c")
            .expect("Claude takes messages back");
        assert!(line.ends_with('\n'), "one line of stream-json");
        let parsed: Value = serde_json::from_str(&line).expect("a JSON line");
        assert_eq!(parsed["type"], "control_request");
        assert_eq!(parsed["request_id"], "4b1c");
        assert_eq!(parsed["request"]["subtype"], "cancel_async_message");
        assert_eq!(parsed["request"]["message_uuid"], "4b1c");
    }

    #[test]
    fn a_running_process_is_switched_by_model_then_effort_and_auto_is_null() {
        let parse = |line: &String| -> Value {
            assert!(line.ends_with('\n'), "one line of stream-json");
            serde_json::from_str(line).expect("a JSON line")
        };
        let lines = ClaudeAdapter.switch_lines(Some("claude-fable-5-2"), Some("low"));
        let [model, effort] = lines.as_slice() else {
            panic!("one line for the model, one for the effort: {lines:?}");
        };
        let (model, effort) = (parse(model), parse(effort));
        assert_eq!(model["type"], "control_request");
        assert_eq!(model["request"]["subtype"], "set_model");
        assert_eq!(model["request"]["model"], "claude-fable-5-2");
        assert_eq!(effort["request"]["subtype"], "apply_flag_settings");
        assert_eq!(effort["request"]["settings"]["effortLevel"], "low");
        for request in [&model, &effort] {
            let id = request["request_id"].as_str().expect("a request id");
            assert!(
                id.starts_with(SWITCH_REQUEST_PREFIX),
                "{id} is told apart from a withdrawal"
            );
        }

        let auto = ClaudeAdapter.switch_lines(Some(""), None);
        assert_eq!(parse(&auto[0])["request"]["model"], Value::Null);
        assert_eq!(parse(&auto[1])["request"]["settings"]["effortLevel"], Value::Null);
    }

    #[test]
    fn oneshot_sends_the_prompt_on_stdin_with_no_tools() {
        let call = ClaudeAdapter.oneshot_invocation("write a commit message", None);
        assert_eq!(call.stdin.as_deref(), Some("write a commit message"));
        assert!(!call.args.iter().any(|arg| arg.contains("commit message")));
        assert!(call.args.contains(&"--tools".to_string()));
        assert!(call.args.contains(&"--system-prompt".to_string()));
    }

    #[test]
    fn model_and_effort_are_forwarded_when_set() {
        let args = build_args(
            None,
            Some("opus"),
            Some("high"),
            Permission::Full,
            ToolSet::Everything,
        );
        let model_at = args.iter().position(|a| a == "--model").expect("--model present");
        assert_eq!(args.get(model_at + 1).map(String::as_str), Some("opus"));
        let effort_at = args
            .iter()
            .position(|a| a == "--effort")
            .expect("--effort present");
        assert_eq!(args.get(effort_at + 1).map(String::as_str), Some("high"));
    }

    #[test]
    fn empty_overrides_fall_back_to_cli_defaults() {
        let args = build_args(None, Some(""), Some(""), Permission::Full, ToolSet::Everything);
        assert!(!args.contains(&"--model".to_string()));
        assert!(!args.contains(&"--effort".to_string()));
    }

    #[test]
    fn oneshot_result_is_read_from_the_result_field() {
        let text = ClaudeAdapter
            .parse_oneshot(r#"{"type":"result","result":"  fix: guard null path  "}"#)
            .expect("parsed");
        assert_eq!(text, "fix: guard null path");
    }

    #[test]
    fn oneshot_without_a_result_field_is_an_error() {
        assert!(ClaudeAdapter.parse_oneshot(r#"{"type":"result"}"#).is_err());
    }

    #[test]
    fn mcp_list_reads_name_target_and_status_and_skips_the_header() {
        let stdout = "Checking MCP server health…\n\n\
            claude.ai Notion: https://mcp.notion.com/mcp - ! Needs authentication\n\
            local-fs: npx -y server-filesystem . - ✓ Connected\n";
        let servers = ClaudeAdapter.parse_mcp_list(stdout);
        assert_eq!(servers.len(), 2);
        assert_eq!(servers[0].name, "claude.ai Notion");
        assert_eq!(servers[0].target, "https://mcp.notion.com/mcp");
        assert_eq!(servers[0].status, "! Needs authentication");
        assert_eq!(servers[1].target, "npx -y server-filesystem .");
    }

    #[test]
    fn an_mcp_server_without_a_status_still_lists() {
        let servers = ClaudeAdapter.parse_mcp_list("solo: https://example.com/mcp\n");
        assert_eq!(servers.len(), 1);
        assert_eq!(servers[0].status, "");
    }

    #[test]
    fn http_and_stdio_servers_use_the_flags_the_cli_documents() {
        let http = ClaudeAdapter.mcp_add_args(&McpServerSpec {
            name: "sentry".into(),
            target: "https://mcp.sentry.dev/mcp".into(),
            env: Vec::new(),
        });
        assert_eq!(
            http,
            vec![
                "mcp",
                "add",
                "--transport",
                "http",
                "sentry",
                "https://mcp.sentry.dev/mcp"
            ]
        );

        let stdio = ClaudeAdapter.mcp_add_args(&McpServerSpec {
            name: "gh".into(),
            target: "npx -y server-github".into(),
            env: vec!["TOKEN=abc".into()],
        });
        assert_eq!(
            stdio,
            vec![
                "mcp",
                "add",
                "gh",
                "-e",
                "TOKEN=abc",
                "--",
                "npx",
                "-y",
                "server-github"
            ]
        );
    }

    #[test]
    fn sign_in_state_comes_from_the_status_json_not_the_exit_code() {
        assert!(ClaudeAdapter.is_signed_in(true, r#"{"loggedIn":true}"#));
        assert!(!ClaudeAdapter.is_signed_in(true, r#"{"loggedIn":false}"#));
        assert!(!ClaudeAdapter.is_signed_in(false, r#"{"loggedIn":true}"#));
        assert!(!ClaudeAdapter.is_signed_in(true, "unexpected output"));
    }

    #[test]
    fn the_api_key_rides_the_variable_the_cli_documents() {
        // Verified against the real binary: with this set,
        // `claude -p` answers from the key and says it overrides the login.
        assert_eq!(
            ClaudeAdapter.api_key_route(),
            Some(ApiKeyRoute::Env {
                variable: "ANTHROPIC_API_KEY".into()
            })
        );
    }

    #[test]
    fn the_status_says_whether_the_injected_key_arrived() {
        // Both shapes captured from the real CLI.
        let with_key = r#"{"loggedIn":true,"authMethod":"claude.ai","apiKeySource":"ANTHROPIC_API_KEY"}"#;
        let without = r#"{"loggedIn":true,"authMethod":"claude.ai","email":"a@b.c"}"#;
        assert_eq!(ClaudeAdapter.probe_sees_api_key(with_key), Some(true));
        assert_eq!(ClaudeAdapter.probe_sees_api_key(without), Some(false));
        // Not JSON at all: the CLI told us nothing, so Aime claims nothing.
        assert_eq!(ClaudeAdapter.probe_sees_api_key("command not found"), None);
    }

    #[test]
    fn aime_sets_the_compact_window_unless_the_environment_already_names_one() {
        assert_eq!(auto_compact_window(None), Some(AUTO_COMPACT_WINDOW));
        assert_eq!(auto_compact_window(Some(OsStr::new("600k"))), None);
    }
}
