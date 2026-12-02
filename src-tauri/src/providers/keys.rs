//! Where a provider's API key lives.
//!
//! One JSON file in Aime's own config folder, `provider id -> key`. Plaintext
//! by deliberate choice: the CLIs this key is handed to keep their own
//! credentials the same way (`~/.claude/.credentials.json`, `~/.codex/auth.json`),
//! so an OS keyring here would guard one copy of a secret whose other copy sits
//! in a file anyway — while adding a native dependency the rest of the app does
//! not carry. On Unix the file is made owner-only, which is what the CLIs do too.
//!
//! A key can be paused: it stays stored but is not handed to the CLI, which
//! then runs on its own sign-in - a subscription, say, until its limit resets.
//!
//! The contract with the frontend is write-only: a key goes in through
//! `provider_set_api_key` and the UI may ask *whether* one exists
//! (`ProviderHealth::api_key`), never what it is.

use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

const FILE_NAME: &str = "api-keys.json";

/// One provider's key, and whether the CLI is given it.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(untagged)]
enum StoredKey {
    Entry {
        key: String,
        #[serde(default)]
        paused: bool,
    },
    /// The file as written before keys could be paused: a key in use.
    Bare(String),
}

impl StoredKey {
    fn secret(&self) -> &str {
        match self {
            Self::Entry { key, .. } | Self::Bare(key) => key,
        }
    }

    fn paused(&self) -> bool {
        matches!(self, Self::Entry { paused: true, .. })
    }
}

fn keys_path(config_dir: &Path) -> PathBuf {
    config_dir.join(FILE_NAME)
}

/// Every stored key. A missing file is the normal first-run state; a malformed
/// one is reported and treated as empty rather than blocking every AI feature
/// behind a parse error (the same contract as `generic::load`).
fn read_all(config_dir: &Path) -> BTreeMap<String, StoredKey> {
    let path = keys_path(config_dir);
    let Ok(text) = std::fs::read_to_string(&path) else {
        return BTreeMap::new();
    };
    match serde_json::from_str(&text) {
        Ok(keys) => keys,
        Err(err) => {
            eprintln!(
                "[providers] {} is not valid JSON ({err}); ignoring it",
                path.display()
            );
            BTreeMap::new()
        }
    }
}

fn write_all(config_dir: &Path, keys: &BTreeMap<String, StoredKey>) -> Result<(), String> {
    std::fs::create_dir_all(config_dir).map_err(|e| format!("Could not create the config folder: {e}"))?;
    let path = keys_path(config_dir);
    let json = serde_json::to_string_pretty(keys).map_err(|e| e.to_string())?;
    std::fs::write(&path, json).map_err(|e| format!("Could not write {}: {e}", path.display()))?;
    restrict_to_owner(&path)
}

/// The key to hand the provider's CLI: none when there is none, or it is paused.
pub fn api_key(config_dir: &Path, provider_id: &str) -> Option<String> {
    read_all(config_dir)
        .remove(provider_id)
        .filter(|stored| !stored.paused())
        .map(|stored| stored.secret().to_owned())
}

/// The stored key whether in use or paused, for checking it with its service.
pub fn stored_api_key(config_dir: &Path, provider_id: &str) -> Option<String> {
    read_all(config_dir)
        .remove(provider_id)
        .map(|stored| stored.secret().to_owned())
}

/// Whether a key is stored for the provider but paused.
pub fn api_key_paused(config_dir: &Path, provider_id: &str) -> bool {
    read_all(config_dir)
        .get(provider_id)
        .is_some_and(StoredKey::paused)
}

/// Stores a provider's key, in use; an empty (or whitespace) key removes the entry.
pub fn set_api_key(config_dir: &Path, provider_id: &str, key: &str) -> Result<(), String> {
    let mut keys = read_all(config_dir);
    let trimmed = key.trim();
    if trimmed.is_empty() {
        keys.remove(provider_id);
    } else {
        keys.insert(
            provider_id.to_string(),
            StoredKey::Entry {
                key: trimmed.to_string(),
                paused: false,
            },
        );
    }
    write_all(config_dir, &keys)
}

/// Pauses the provider's key, or puts it back in use. Without a stored key
/// there is nothing to switch, which is an error rather than a quiet no-op.
pub fn set_api_key_paused(config_dir: &Path, provider_id: &str, paused: bool) -> Result<(), String> {
    let mut keys = read_all(config_dir);
    let stored = keys
        .get_mut(provider_id)
        .ok_or_else(|| format!("No API key is stored for {provider_id}"))?;
    *stored = StoredKey::Entry {
        key: stored.secret().to_owned(),
        paused,
    };
    write_all(config_dir, &keys)
}

/// Owner-only permissions where the OS expresses them per file. On Windows the
/// file inherits the user profile's ACL, which is already not world-readable.
#[cfg(unix)]
fn restrict_to_owner(path: &Path) -> Result<(), String> {
    use std::os::unix::fs::PermissionsExt;
    std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o600))
        .map_err(|e| format!("Could not restrict {}: {e}", path.display()))
}

#[cfg(not(unix))]
fn restrict_to_owner(_path: &Path) -> Result<(), String> {
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn scratch(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("aime-keys-test-{name}"));
        let _ = std::fs::remove_dir_all(&dir);
        dir
    }

    #[test]
    fn a_key_round_trips_and_an_empty_key_removes_it() {
        let dir = scratch("roundtrip");
        assert_eq!(api_key(&dir, "claude"), None, "a missing file means no key");

        set_api_key(&dir, "claude", "  sk-ant-test  ").expect("store");
        assert_eq!(
            api_key(&dir, "claude"),
            Some("sk-ant-test".into()),
            "stored trimmed"
        );
        assert_eq!(api_key(&dir, "codex"), None, "keys are per provider");

        set_api_key(&dir, "claude", "   ").expect("clear");
        assert_eq!(api_key(&dir, "claude"), None, "an empty key clears the entry");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_second_provider_does_not_disturb_the_first() {
        let dir = scratch("two");
        set_api_key(&dir, "claude", "one").expect("store claude");
        set_api_key(&dir, "gemini", "two").expect("store gemini");
        assert_eq!(api_key(&dir, "claude"), Some("one".into()));
        assert_eq!(api_key(&dir, "gemini"), Some("two".into()));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_corrupt_file_reads_as_empty_and_is_recoverable() {
        let dir = scratch("corrupt");
        std::fs::create_dir_all(&dir).expect("mkdir");
        std::fs::write(keys_path(&dir), "not json").expect("corrupt it");
        assert_eq!(
            api_key(&dir, "claude"),
            None,
            "corruption must not panic or block"
        );

        set_api_key(&dir, "claude", "sk-new").expect("writing over corruption");
        assert_eq!(api_key(&dir, "claude"), Some("sk-new".into()));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_paused_key_stays_stored_but_is_not_handed_over() {
        let dir = scratch("paused");
        set_api_key(&dir, "claude", "sk-ant-test").expect("store");
        set_api_key_paused(&dir, "claude", true).expect("pause");
        assert_eq!(api_key(&dir, "claude"), None, "the CLI runs on its own sign-in");
        assert!(api_key_paused(&dir, "claude"));
        assert_eq!(stored_api_key(&dir, "claude"), Some("sk-ant-test".into()));

        set_api_key_paused(&dir, "claude", false).expect("resume");
        assert_eq!(api_key(&dir, "claude"), Some("sk-ant-test".into()));
        assert!(!api_key_paused(&dir, "claude"));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_key_written_before_pausing_existed_reads_as_in_use() {
        let dir = scratch("bare");
        std::fs::create_dir_all(&dir).expect("mkdir");
        std::fs::write(keys_path(&dir), r#"{"claude":"sk-ant-old"}"#).expect("old file");
        assert_eq!(api_key(&dir, "claude"), Some("sk-ant-old".into()));
        assert!(!api_key_paused(&dir, "claude"));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn pausing_without_a_key_is_refused() {
        let dir = scratch("nokey");
        assert!(set_api_key_paused(&dir, "claude", true).is_err());
        let _ = std::fs::remove_dir_all(&dir);
    }
}
