//! The keeper supplies evidence. Only an account failure starts a process
//! episode and only a successful final Stop ends it.
use super::*;
use std::{
    collections::HashSet,
    fs,
    path::{Path, PathBuf},
};

#[derive(Default, serde::Serialize, Deserialize)]
pub(super) struct Wall {
    pub(super) pid: Option<i64>,
    observed: Option<i64>,
    used: i64,
    kind: Option<String>,
    menu: Option<String>,
    probes: HashSet<String>,
    pub(super) epoch: u64,
}
#[derive(Clone, Copy, Debug, PartialEq)]
struct Delivery {
    active: bool,
    probe: Option<i64>,
    latest: i64,
}
impl Wall {
    fn observe(&mut self, clear: Option<i64>, refusal: i64) -> bool {
        if let Some(c) = clear.filter(|c| *c >= refusal.div_euclid(1000) * 1000) {
            if self.observed != Some(c) {
                self.observed = Some(c);
                return true;
            }
        }
        false
    }
    fn delivery(&self, keeper: Option<&Keeper>, since: Option<i64>, refusal: i64) -> Delivery {
        let held = keeper.is_some_and(|k| k.in_wall);
        let clear = keeper
            .and_then(|k| k.cleared)
            .filter(|c| *c >= refusal && since.is_none_or(|s| *c >= s - 60_000))
            .or(self.observed);
        let probe = clear.filter(|c| !held && since.is_some() && *c > self.used);
        Delivery {
            active: held || (since.is_some() && probe.is_none()),
            probe,
            latest: refusal
                .max(since.unwrap_or(0))
                .max(keeper.and_then(|k| k.last_wall).unwrap_or(0)),
        }
    }
    fn spend(&mut self, delivery: Delivery, id: &str, success: bool) -> bool {
        if let Some(clear) = delivery.probe.filter(|_| success) {
            self.used = clear;
            self.probes.insert(id.into());
            return true;
        }
        false
    }
}
fn at(row: &Value, name: &str) -> Option<i64> {
    row[name].as_str().and_then(crate::render::parse_iso)
}
fn load(
    dir: &Path,
    tmux: Option<&str>,
    agent: &str,
    project: Option<&Path>,
    now: i64,
) -> Option<Keeper> {
    if dir.join("OFF").exists() {
        return None;
    }
    let read = |path: &Path| -> Option<(i64, Value)> {
        let row: Value = serde_json::from_slice(&fs::read(path).ok()?).ok()?;
        let updated = at(&row, "updated_at")?;
        (now.abs_diff(updated) < WALL_FILE_FRESH_MS as u64
            && row["episode"].as_str().is_some_and(|s| !s.is_empty()))
        .then_some((updated, row))
    };
    let exact = |v: &Value| tmux.is_some() && v["tmux"].as_str() == tmux;
    let mut best = tmux.and_then(|name| {
        let key: String = name
            .chars()
            .map(|c| {
                if c.is_ascii_alphanumeric() || "._-".contains(c) {
                    c
                } else {
                    '_'
                }
            })
            .collect();
        read(&dir.join(format!("{key}.json")))
            .filter(|(_, r)| exact(r))
            .map(|(t, r)| (3, t, r))
    });
    if best.is_none() && (!agent.is_empty() || project.is_some()) {
        let project = project.and_then(|p| std::path::absolute(p).ok());
        for f in fs::read_dir(dir).ok()?.flatten() {
            let name = f.file_name().to_string_lossy().to_string();
            if !name.ends_with(".json") || name.starts_with('.') || name.contains(".held-") {
                continue;
            }
            let Some((ts, r)) = read(&f.path()) else {
                continue;
            };
            let rank = if exact(&r) {
                3
            } else if !agent.is_empty() && r["agent"] == agent {
                2
            } else if project.is_some()
                && r["transcript"]
                    .as_str()
                    .and_then(|s| Path::new(s).parent())
                    .and_then(|p| std::path::absolute(p).ok())
                    == project
            {
                1
            } else {
                continue;
            };
            if best.as_ref().is_none_or(|(b, t, _)| (rank, ts) > (*b, *t)) {
                best = Some((rank, ts, r))
            }
        }
    }
    let (_, _, row) = best?;
    let (t, h) = (at(&row, "last_transcript_wall"), at(&row, "last_wall_at"));
    Some(Keeper {
        in_wall: row["in_wall"] == true,
        episode: row["episode"].as_str()?.into(),
        cleared: at(&row, "cleared_at"),
        last_wall: if pf7_pull::truth(&row["in_wall"]) {
            t.max(h)
        } else {
            t.or(h)
        },
        reset: row["resets_at"]
            .as_str()
            .filter(|s| !s.is_empty())
            .map(str::to_owned),
    })
}
fn wall_changed(old: Option<&Keeper>, new: Option<&Keeper>) -> bool {
    let held = |k: Option<&Keeper>| k.is_some_and(|r| r.in_wall);
    held(old) != held(new)
        || new.is_some_and(|k| {
            if k.in_wall {
                old.is_none_or(|o| o.episode != k.episode)
            } else {
                k.cleared.is_some() && old.and_then(|o| o.cleared) != k.cleared
            }
        })
}
impl Handle {
    /// x1 may already have observed a clear before our next cached read.
    #[allow(dead_code)]
    pub(crate) async fn keeper_changed(&self, clear: Option<i64>) {
        let _ = self.tx.send(Msg::KeeperChanged(clear)).await;
    }
}
impl Agent {
    pub(super) async fn keeper_changed(&mut self, clear: Option<i64>) {
        self.keeper_read_at = 0;
        self.groups.advance();
        if self
            .wall_since
            .is_some_and(|s| clear.is_some_and(|c| c >= s - 60_000))
            && self.wall.observe(clear, self.wall_refused_at)
        {
            self.wall.epoch += 1;
            self.save_wall().await;
        }
    }
    pub(super) async fn read_wall(&mut self) -> Res<()> {
        let name = self.name.clone();
        let data = self
            .store
            .call(move |db| {
                db.query_row(
                    "SELECT since,refusal,detail,refused FROM pf7_wall WHERE agent=?1",
                    [name],
                    |r| {
                        Ok((
                            r.get::<_, i64>(0)?,
                            r.get::<_, i64>(1)?,
                            r.get::<_, String>(2)?,
                            r.get::<_, String>(3)?,
                        ))
                    },
                )
                .optional()
            })
            .await?;
        if let Some((since, refusal, wall, refused)) = data {
            self.wall_since = Some(since);
            self.wall_refused_at = refusal;
            self.wall = serde_json::from_str(&wall)?;
            self.wall_refused = serde_json::from_str(&refused)?;
        }
        Ok(())
    }
    async fn save_wall(&self) {
        let (name, since, refusal, detail, refused) = (
            self.name.clone(),
            self.wall_since,
            self.wall_refused_at,
            json!(self.wall).to_string(),
            json!(self.wall_refused).to_string(),
        );
        if self.store.call(move|db|match since{
            None=>db.execute("DELETE FROM pf7_wall WHERE agent=?1",[name]),
            Some(since)=>db.execute("INSERT OR REPLACE INTO pf7_wall(agent,since,refusal,detail,refused) VALUES(?1,?2,?3,?4,?5)",rusqlite::params![name,since,refusal,detail,refused])
        }).await.is_err(){tracing::error!("{}: could not persist wall clocks",self.name)}
    }
    pub(super) async fn refresh_wall(&mut self) {
        let now = now_ms();
        let cfg = self.deps.settings.as_ref();
        if self.deps.lab
            || cfg.is_some_and(|c| {
                c.usage_wall_read
                    .as_deref()
                    .is_some_and(|v| v.trim() == "0")
            })
        {
            return;
        }
        let cache = cfg
            .and_then(|c| c.usage_wall_cache_ms)
            .filter(|n| *n >= 0)
            .unwrap_or(5000);
        if now - self.keeper_read_at < cache {
            return;
        }
        self.keeper_read_at = now;
        let dir = cfg
            .and_then(|c| c.usage_wall_dir.clone())
            .filter(|d| !d.as_os_str().is_empty())
            .unwrap_or_else(|| {
                PathBuf::from(std::env::var_os("HOME").unwrap_or_default())
                    .join(".claude/usage-wall")
            });
        let new = load(
            &dir,
            self.deps.tmux.as_deref(),
            &self.name,
            self.main_transcript().as_deref().and_then(Path::parent),
            now,
        );
        let changed = wall_changed(self.keeper.as_ref(), new.as_ref());
        let clear = new.as_ref().filter(|k| !k.in_wall).and_then(|k| k.cleared);
        self.keeper = new;
        if changed {
            self.wall.epoch += 1;
            self.groups.advance();
            if self
                .wall_since
                .is_some_and(|s| clear.is_some_and(|c| c >= s - 60_000))
                && self.wall.observe(clear, self.wall_refused_at)
            {
                self.save_wall().await;
            }
        }
    }
    fn delivery(&self) -> Delivery {
        self.wall
            .delivery(self.keeper.as_ref(), self.wall_since, self.wall_refused_at)
    }
    pub(super) fn allowed(&self, person: bool, id: Option<&str>) -> bool {
        let refused = id.is_some_and(|s| self.wall_refused.contains(s));
        if person {
            return !refused;
        }
        let d = self.delivery();
        wall_allows(d.active, refused, false, now_ms() - d.latest)
    }
    pub(super) fn active_wall(&self) -> bool {
        self.delivery().active
    }
    pub(super) fn next_wall(&self) -> i64 {
        self.delivery().latest + WALL_PACE.as_millis() as i64
    }
    pub(super) async fn spend_probe(&mut self, item: &Item) {
        let id = item
            .claim
            .as_ref()
            .map(|c| c.item.as_str())
            .unwrap_or(&item.key);
        if self.wall.spend(self.delivery(), id, true) {
            self.save_wall().await;
        }
    }
    pub(super) fn retry_after(&self) -> Value {
        json!({"retry_after":self.keeper.as_ref().and_then(|k|k.reset.as_ref())})
    }
    pub(super) fn limit_report(&self, id: &str) -> (&'static str, Value) {
        (
            if self.wall.probes.contains(id) {
                "usage_limit_probe"
            } else {
                "usage_limit"
            },
            self.retry_after(),
        )
    }
    pub(super) async fn account_refused(&mut self, error: &str) {
        self.refresh_wall().await;
        self.wall_since.get_or_insert(now_ms());
        self.wall_refused_at = now_ms();
        self.wall.kind = Some(error.into());
        self.wall.epoch += 1;
        self.wall.pid = self.main_pid;
        self.wall.observed = None;
        self.wall_refused.extend(self.bound.iter().map(|i| {
            i.claim
                .as_ref()
                .map_or_else(|| i.key.clone(), |c| c.item.clone())
        }));
        self.wall_refused.extend(
            self.direct
                .iter()
                .filter(|d| d.bound.is_none() || d.bound == self.turn)
                .map(|d| d.row.clone()),
        );
        self.save_wall().await;
        self.turn_outputs.clear();
        let digests = self
            .bound
            .iter()
            .filter(|r| r.kind == "digest" && r.meta["cards"].is_array())
            .map(|r| r.key.clone())
            .collect::<HashSet<_>>();
        let mut changes = vec![];
        for item in &mut self.bound {
            if item.claim.is_some() {
                continue;
            }
            if !item.meta.is_object() {
                item.meta = json!({})
            }
            undo_cards(&mut item.meta, &digests);
            item.meta["waited"] = json!("wall");
            item.meta["reason"] = json!(format!("stop_failure:{error}"));
            item.meta["wall_gen"] = json!(self.main_pid);
            if let Some(fields) = item.meta.as_object_mut() {
                for k in ["gen", "prompt_id", "via_pull", "fail_retry_at"] {
                    fields.remove(k);
                }
            }
            changes.push((item.id, item.meta.to_string()));
        }
        if !changes.is_empty() {
            let _ = self
                .store
                .call(move |db| {
                    let tx = db.transaction()?;
                    for (id, meta) in changes {
                        tx.execute(
                            "UPDATE item SET meta=?2 WHERE id=?1",
                            rusqlite::params![id, meta],
                        )?;
                    }
                    tx.commit()
                })
                .await;
        }
        self.give_back("usage_limit").await;
        self.drop_direct("usage_limit").await;
        self.last_turn = None;
    }
    pub(super) async fn successful_stop(&mut self) {
        if self.wall_since.take().is_none() {
            return;
        }
        self.wall_refused_at = 0;
        self.wall_refused.clear();
        self.wall = Wall::default();
        self.save_wall().await;
    }
}
fn undo_cards(meta: &mut Value, digests: &HashSet<String>) {
    for wait in meta
        .get_mut("waits")
        .and_then(Value::as_array_mut)
        .into_iter()
        .flatten()
    {
        if pf7_pull::truth(&wait["told_at"])
            && wait["told_by"]
                .as_str()
                .is_some_and(|id| digests.contains(id))
        {
            if let Some(o) = wait.as_object_mut() {
                for k in ["told_at", "told_s", "told_via", "told_by"] {
                    o.remove(k);
                }
            }
        }
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn observed_clear_only_spent_on_delivery() {
        let mut wall = Wall::default();
        assert!(wall.observe(Some(12_000), 12_950));
        let d = wall.delivery(None, Some(1), 12_950);
        assert_eq!(d.probe, Some(12_000));
        assert!(!wall.spend(d, "41", false));
        assert_eq!(wall.used, 0);
        assert!(wall.spend(d, "41", true));
        assert_eq!(wall.delivery(None, Some(1), 12_950).probe, None);
        let keeper = Keeper {
            in_wall: true,
            last_wall: Some(18_000),
            cleared: None,
            reset: None,
            episode: "a".into(),
        };
        let d = wall.delivery(Some(&keeper), Some(0), 10_000);
        assert!(!wall_allows(d.active, false, false, 77999 - d.latest));
        assert!(wall_allows(d.active, false, false, 78000 - d.latest));
        assert!(wall_allows(d.active, false, true, 0));
    }
    #[test]
    fn only_digest_matching_told_waits_reopen() {
        let mut m = json!({"waits":[{"told_at":4,"mail_id":81,"told_by":"D","told_s":5},{"told_at":5,"told_by":"E"}]});
        undo_cards(&mut m, &HashSet::from(["D".into()]));
        assert_eq!(m["waits"][0], json!({"mail_id":81}));
        assert_eq!(m["waits"][1]["told_at"], 5);
    }
}
