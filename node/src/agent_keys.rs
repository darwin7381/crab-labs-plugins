//! `onsen-node --agent-keys`: the per-agent settings this build reads from node.toml, one `<key> <kind>` line each.
//! The tool that moves an agent onto the node writes the agent's block from it.
//!
//! Nothing is listed by hand, so a key added to `AgentConf` is here without another line anywhere:
//! - the names are the ones serde matches against the file: `AgentConf`'s derived `Deserialize` hands them to
//!   `deserialize_struct`;
//! - the kind of a key is what the TOML reader itself accepts for it in an `[[agent]]` block.
//!
//! Kinds: `int` (a bare number; a key that also takes a fraction is `int` too), `bool`, `str`. A key that takes any
//! scalar (a number or its text, as the per-agent daemons read their environment) is `str`: the tool then writes
//! the text the daemon had. A key that takes none of these (a list, a table) cannot be written from one value: it
//! is left out, and must be named in `LEFT_OUT` for the tests to pass.
//!
//! `AgentConf` must not flatten a struct in (`#[serde(flatten)]`): serde then reads it as a map and names no key,
//! and a key that `AgentConf` or another flattened struct also declares never reaches the second one. The tests
//! fail when it does.

use std::cell::Cell;

use serde::de::{self, Deserialize, Deserializer, Visitor};

use crate::config::AgentConf;

/// Keys of `AgentConf` that are no single number, boolean or string, and so are not listed.
const LEFT_OUT: &[&str] = &[];

/// Ends the probe: nothing is ever built, only the names are noted.
#[derive(Debug)]
struct Stop;

impl std::fmt::Display for Stop {
    fn fmt(&self, f: &mut std::fmt::Formatter) -> std::fmt::Result {
        f.write_str("probe")
    }
}

impl std::error::Error for Stop {}

impl de::Error for Stop {
    fn custom<T: std::fmt::Display>(_: T) -> Self {
        Stop
    }
}

/// Stands where a table of the file would and notes the names the struct asks for.
struct Names<'a>(&'a Cell<&'static [&'static str]>);

impl<'de> Deserializer<'de> for Names<'_> {
    type Error = Stop;

    fn deserialize_any<V: Visitor<'de>>(self, _: V) -> Result<V::Value, Stop> {
        Err(Stop)
    }

    fn deserialize_struct<V: Visitor<'de>>(self, _: &'static str, fields: &'static [&'static str], _: V) -> Result<V::Value, Stop> {
        self.0.set(fields);
        Err(Stop)
    }

    serde::forward_to_deserialize_any! {
        bool i8 i16 i32 i64 i128 u8 u16 u32 u64 u128 f32 f64 char str string bytes byte_buf option unit unit_struct
        newtype_struct seq tuple tuple_struct map enum identifier ignored_any
    }
}

/// The keys serde reads for an agent's block, in the order `AgentConf` declares them.
fn names() -> &'static [&'static str] {
    let names = Cell::new(&[][..]);
    let _ = AgentConf::deserialize(Names(&names));
    names.get()
}

/// What the TOML reader takes for this key in an agent's block.
fn kind(key: &str) -> Option<&'static str> {
    let takes = |value: &str| {
        let name = if key == "name" { "" } else { "name = \"a\"\n" };
        toml::from_str::<AgentConf>(&format!("{name}{key} = {value}\n")).is_ok()
    };
    match (takes("7"), takes("true"), takes("\"x\"")) {
        (_, _, true) => Some("str"),
        (true, false, false) => Some("int"),
        (false, true, false) => Some("bool"),
        _ => None,
    }
}

/// Every per-agent key of node.toml with its kind.
pub fn list() -> Vec<(&'static str, &'static str)> {
    names().iter().filter_map(|name| Some((*name, kind(name)?))).collect()
}

/// The answer to `--agent-keys`.
pub fn print() {
    for (key, kind) in list() {
        println!("{key} {kind}");
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_keys_of_the_first_build_are_listed_with_their_kinds() {
        let keys = list();
        assert!(
            !names().is_empty(),
            "AgentConf names no key: one of its fields is #[serde(flatten)]. Declare those keys in AgentConf itself: a flattened struct hides every key from --agent-keys, and a key another part also declares never reaches it"
        );
        for known in [
            ("name", "str"), ("token_file", "str"), ("tg_port", "int"), ("inbox_port", "int"), ("workspace", "str"), ("member", "str"),
            ("credential_file", "str"), ("connector_id_file", "str"), ("tg_state_dir", "str"), ("inbox_state_dir", "str"), ("tmux", "str"),
            ("owner", "str"), ("owner_chat", "str"),
        ] {
            assert!(keys.contains(&known), "{known:?} is missing from {keys:?}");
        }
    }

    /// No key of `AgentConf` is missing from the list unless `LEFT_OUT` names it.
    #[test]
    fn no_key_of_agent_conf_is_missed() {
        let listed: Vec<&str> = list().into_iter().map(|(name, _)| name).collect();
        for name in names() {
            assert!(
                listed.contains(name) != LEFT_OUT.contains(name),
                "{name}: a key of AgentConf that takes no number, boolean or string is not listed by --agent-keys and has to be named in agent_keys::LEFT_OUT (and a key that is listed must not be there)"
            );
        }
        for name in LEFT_OUT {
            assert!(names().contains(name), "{name} in LEFT_OUT is no key of AgentConf");
        }
    }

    /// The kinds are right when node.toml itself agrees: every listed key, written with a value of its kind and
    /// nothing else but the name, loads.
    #[test]
    fn a_block_written_from_the_list_loads() {
        let value = |kind: &str| match kind {
            "int" => "7",
            "bool" => "true",
            _ => "\"x\"",
        };
        for (key, kind) in list() {
            let name = if key == "name" { "" } else { "name = \"a\"\n" };
            let block = format!("listen = \"127.0.0.1:1\"\nstate_dir = \"/tmp/x\"\n[[agent]]\n{name}{key} = {}\n", value(kind));
            let loaded = toml::from_str::<crate::config::Config>(&block);
            assert!(loaded.is_ok(), "{key} = {} does not load: {}", value(kind), loaded.err().map(|e| e.to_string()).unwrap_or_default());
        }
    }
}
