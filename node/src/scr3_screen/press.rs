//! A52. Verify the tail and the record on a fresh capture before leaving copy mode.
use super::*;

#[derive(Debug)]
pub enum Press {
    Off,
    Attended,
    Changed(Option<Look>),
    Sent {
        after: Option<Look>,
        left_mode: bool,
        at: i64,
        retried: bool,
        waited_ms: i64,
    },
}
impl Press {
    pub fn abort(&self) -> &'static str {
        match self {
            Self::Off => "switched off before pressing",
            Self::Attended => "a person started typing before pressing",
            _ => "screen changed before pressing",
        }
    }
}
async fn send(io: &dyn Pane, tmux: &str, keys: &[String]) -> Result<()> {
    for (i, k) in keys.iter().enumerate() {
        if i > 0 {
            io.sleep(200).await;
        }
        io.send_key(tmux, model::key(k).ok_or("invalid key")?)
            .await?;
    }
    Ok(())
}
async fn wait(io: &dyn Pane, tmux: &str, hash: &str, screen: Option<&str>) -> Option<Look> {
    let from = io.now();
    io.sleep(2000).await;
    loop {
        let look = io.look(tmux, 0).await?;
        if look.moved(hash, screen) || io.now() - from >= 15000 {
            return Some(look);
        }
        io.sleep(1000).await;
    }
}
pub async fn press_keys(
    io: &dyn Pane,
    tmux: &str,
    hash: &str,
    keys: &[String],
    dry: bool,
    human: bool,
    screen: Option<&str>,
) -> Result<Press> {
    if !io.still_on(tmux) {
        return Ok(Press::Off);
    }
    if !human && io.attended(tmux).await.is_some() {
        return Ok(Press::Attended);
    }
    let before = io.look(tmux, 0).await;
    if !before.as_ref().is_some_and(|b| b.matches(hash, screen)) {
        return Ok(Press::Changed(before));
    }
    if dry {
        return Ok(Press::Sent {
            after: before,
            left_mode: false,
            at: io.now(),
            retried: false,
            waited_ms: 0,
        });
    }
    let left_mode = before.unwrap().in_mode;
    if left_mode {
        io.cancel_mode(tmux).await?
    }
    let at = io.now();
    send(io, tmux, keys).await?;
    let mut after = wait(io, tmux, hash, screen).await;
    let retried = after.as_ref().is_some_and(|x| !x.moved(hash, screen)) && io.still_on(tmux);
    if retried {
        if after.as_ref().unwrap().in_mode {
            io.cancel_mode(tmux).await?
        }
        send(io, tmux, keys).await?;
        after = wait(io, tmux, hash, screen).await;
    }
    Ok(Press::Sent {
        after,
        left_mode,
        at,
        retried,
        waited_ms: io.now() - at,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::{
        atomic::{AtomicI64, Ordering::Relaxed},
        Mutex,
    };
    #[derive(Default)]
    struct Fake {
        now: AtomicI64,
        change: i64,
        keys: Mutex<Vec<String>>,
    }
    impl Clock for Fake {
        fn now(&self) -> i64 {
            self.now.load(Relaxed)
        }
        fn sleep(&self, ms: u64) -> Work<'_, ()> {
            self.now.fetch_add(ms as i64, Relaxed);
            Box::pin(async {})
        }
    }
    impl Pane for Fake {
        fn still_on(&self, _: &str) -> bool {
            true
        }
        fn look<'a>(&'a self, _: &'a str, age: i64) -> Work<'a, Option<Look>> {
            assert_eq!(age, 0);
            Box::pin(async {
                Some(Look {
                    hash: "t".into(),
                    screen_hash: Some(if self.now() >= self.change { "x" } else { "s" }.into()),
                    ..Look::default()
                })
            })
        }
        fn send_key<'a>(&'a self, _: &'a str, k: &'a str) -> Work<'a, Result<()>> {
            self.keys.lock().unwrap().push(k.into());
            Box::pin(async { Ok(()) })
        }
    }
    #[tokio::test]
    async fn change_before_during_and_after_retry() {
        for (change, count, ms) in [
            (0, 0, 0),
            (13000, 1, 13000),
            (16000, 2, 17000),
            (50000, 2, 30000),
        ] {
            let f = Fake {
                change,
                ..Fake::default()
            };
            let p = press_keys(&f, "p", "t", &["Enter".into()], false, false, Some("s"))
                .await
                .unwrap();
            assert_eq!(f.now(), ms);
            assert_eq!(f.keys.lock().unwrap().len(), count);
            if let Press::Sent {
                retried, waited_ms, ..
            } = p
            {
                assert_eq!(retried, count == 2);
                assert_eq!(waited_ms, ms)
            } else {
                assert!(matches!(p, Press::Changed(_)))
            }
        }
    }
}
