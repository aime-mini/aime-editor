//! Whether a stored API key is still accepted by the service it belongs to.
//!
//! No CLI checks a key when it is handed one, and a rejected key shows only as
//! a turn that fails - `claude -p` retries for minutes first. Keys expire, so
//! Aime asks the service itself, with a request that costs nothing: listing
//! the models the key can use. The service is known by the variable the key
//! travels in; a key in any other variable cannot be checked, and is reported
//! as such rather than guessed at.
//!
//! Measured with a made-up key: Anthropic and OpenAI answer `401`; Google
//! answers `400` whose body names `API_KEY_INVALID`.

use super::adapter::ApiKeyRoute;
use super::{adapter_for, config_dir, keys};
use serde::Serialize;
use tauri::AppHandle;

/// What the service said about the key.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum KeyVerdict {
    Valid,
    Rejected,
    /// No answer that says either: offline, a service error, or a key in a
    /// variable Aime knows no service for.
    Unknown,
}

/// A request that lists models, the cheapest one a key can be asked to pass.
struct Probe {
    url: String,
    headers: Vec<(&'static str, String)>,
}

/// The probe for a key carried in `variable`, when Aime knows its service.
fn probe_for(variable: &str, key: &str) -> Option<Probe> {
    match variable {
        "ANTHROPIC_API_KEY" => Some(Probe {
            url: "https://api.anthropic.com/v1/models?limit=1".into(),
            headers: vec![
                ("x-api-key", key.to_owned()),
                ("anthropic-version", "2023-06-01".into()),
            ],
        }),
        "OPENAI_API_KEY" => Some(Probe {
            url: "https://api.openai.com/v1/models".into(),
            headers: vec![("authorization", format!("Bearer {key}"))],
        }),
        "GEMINI_API_KEY" | "GOOGLE_API_KEY" => Some(Probe {
            url: "https://generativelanguage.googleapis.com/v1beta/models?pageSize=1".into(),
            headers: vec![("x-goog-api-key", key.to_owned())],
        }),
        _ => None,
    }
}

/// The verdict an answer carries.
fn verdict_of(status: u16, body: &str) -> KeyVerdict {
    match status {
        200..=299 => KeyVerdict::Valid,
        401 | 403 => KeyVerdict::Rejected,
        400 if body.contains("API_KEY_") => KeyVerdict::Rejected,
        _ => KeyVerdict::Unknown,
    }
}

/// Asks the service whether the provider's stored key - in use or paused -
/// is still accepted. `Unknown` when there is no key Aime holds or no service
/// it knows to ask.
#[tauri::command]
pub async fn provider_check_api_key(app: AppHandle, provider_id: String) -> Result<KeyVerdict, String> {
    let adapter = adapter_for(&provider_id)?;
    let Some(ApiKeyRoute::Env { variable }) = adapter.api_key_route() else {
        return Ok(KeyVerdict::Unknown);
    };
    let Some(key) = keys::stored_api_key(&config_dir(&app)?, &provider_id) else {
        return Ok(KeyVerdict::Unknown);
    };
    let Some(probe) = probe_for(&variable, &key) else {
        return Ok(KeyVerdict::Unknown);
    };
    Ok(ask(probe).await)
}

async fn ask(probe: Probe) -> KeyVerdict {
    let client = match crate::trackers::http::client() {
        Ok(client) => client,
        Err(err) => {
            eprintln!("[key_check] no HTTP client: {err}");
            return KeyVerdict::Unknown;
        }
    };
    let request = probe
        .headers
        .iter()
        .fold(client.get(&probe.url), |request, (name, value)| {
            request.header(*name, value)
        });
    let response = match request.send().await {
        Ok(response) => response,
        Err(err) => {
            // The key is the secret here, never the URL, so the error can be logged.
            eprintln!("[key_check] {} did not answer: {err}", probe.url);
            return KeyVerdict::Unknown;
        }
    };
    let status = response.status().as_u16();
    let body = response.text().await.unwrap_or_default();
    verdict_of(status, &body)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn each_known_variable_names_its_service() {
        let anthropic = probe_for("ANTHROPIC_API_KEY", "k").expect("anthropic");
        assert!(anthropic.url.starts_with("https://api.anthropic.com/"));
        assert!(anthropic.headers.contains(&("x-api-key", "k".into())));
        let openai = probe_for("OPENAI_API_KEY", "k").expect("openai");
        assert!(openai.headers.contains(&("authorization", "Bearer k".into())));
        assert!(probe_for("GEMINI_API_KEY", "k").is_some());
        assert!(probe_for("MY_OWN_CLI_KEY", "k").is_none());
    }

    #[test]
    fn the_answers_measured_read_as_measured() {
        assert_eq!(verdict_of(200, "{}"), KeyVerdict::Valid);
        assert_eq!(
            verdict_of(401, r#"{"error":{"message":"invalid x-api-key"}}"#),
            KeyVerdict::Rejected
        );
        assert_eq!(
            verdict_of(400, r#"{"error":{"details":[{"reason":"API_KEY_INVALID"}]}}"#),
            KeyVerdict::Rejected
        );
        assert_eq!(verdict_of(400, "bad request"), KeyVerdict::Unknown);
        assert_eq!(verdict_of(529, "overloaded"), KeyVerdict::Unknown);
    }

    /// Talks to the real services with a made-up key: each must refuse it.
    #[tokio::test]
    #[ignore = "needs the network"]
    async fn a_made_up_key_is_rejected_by_every_service() {
        for variable in ["ANTHROPIC_API_KEY", "OPENAI_API_KEY", "GEMINI_API_KEY"] {
            let probe = probe_for(variable, "made-up-key").expect("probe");
            assert_eq!(ask(probe).await, KeyVerdict::Rejected, "{variable}");
        }
    }
}
