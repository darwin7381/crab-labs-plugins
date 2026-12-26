//! A47–A48. A model request spans all retries. Its manifest guard spans
//! the same interval, while the machine-default snapshot is per attempt.
use super::{
    execute::{waited, Attempt, CLEARED, SETTLE},
    job::{Error, Job},
    model::{selection, valid_model, Selection},
    observe::{Observed, Source},
    pane::SYNC_INPUT,
    *,
};

fn retry(result: &str) -> bool {
    result != SYNC_INPUT
        && !["輸入框已有文字", "模型代號無效", "都沒起來"]
            .iter()
            .any(|s| result.contains(s))
}
fn reason(result: &str) -> &str {
    if let Some(s) = result.strip_prefix("沒送：") {
        return s.strip_prefix("畫面上是").unwrap_or(s);
    }
    let rest = result
        .strip_prefix("沒換成")
        .or_else(|| result.strip_prefix("沒清掉"))
        .or_else(|| {
            let (cmd, s) = result.split_once(" 沒執行")?;
            (!cmd.is_empty() && !cmd.contains(char::is_whitespace)).then_some(s)
        });
    rest.and_then(|s| s.strip_prefix('：').or_else(|| s.strip_prefix("，畫面上是")))
        .unwrap_or(result)
}
impl Controller {
    async fn cleared_since(&self, typed: &Main) -> bool {
        let io = self.io();
        let until = io.now() + SETTLE.min(self.settings.verify_ms);
        loop {
            if let Lookup::Found(m) = io.main() {
                return m.pid == typed.pid && m.sid != typed.sid;
            }
            if io.now() >= until {
                return false;
            }
            io.sleep((until - io.now()).clamp(1, 100)).await;
        }
    }
    async fn again(&self, n: usize, result: &str, job: &mut Job) {
        let _ = job
            .notice(format!("第 {n} 次沒成功（{}），自己再試一次", reason(result)), None)
            .await;
        self.io().sleep(self.settings.retry_ms).await;
    }
    pub(super) async fn command(&self, cmd: &str, job: &mut Job) -> Result<String, Error> {
        if let Some(model) = cmd.strip_prefix("/model ") {
            if !valid_model(model) {
                return Ok(format!("沒送：模型代號無效（{model}）"));
            }
            let value = model.to_string();
            let io = self.controls.io.clone();
            let write_error = self.trans(move |t| t.begin(&value, || io.now())).await;
            let result = self.switch_model(cmd, model, write_error, job).await;
            let now = self.io().now();
            self.trans(move |t| t.finish(now)).await;
            return result;
        }
        let tries = self.settings.tries.max(1);
        for n in 1..=tries {
            let mut a = Attempt {
                receipted: n > 1,
                ..Default::default()
            };
            let result = match a.execute(self, cmd, job).await {
                Err(e) if n == 1 => return Err(e),
                Err(e) => format!("{cmd} 沒執行：{}", e.reason()),
                Ok(None) => return Ok(format!("{cmd} 沒執行")),
                Ok(Some(s)) => s,
            };
            if cmd == "/clear" && !result.starts_with('✅') {
                if let Some(typed) = a.typed.as_ref() {
                    if self.cleared_since(typed).await {
                        return Ok(CLEARED.into());
                    }
                }
            }
            if result.starts_with('✅') || n == tries || !retry(&result) {
                return Ok(result);
            }
            self.again(n, &result, job).await;
        }
        unreachable!()
    }
    async fn switch_model(
        &self,
        cmd: &str,
        model: &str,
        write_error: Option<String>,
        job: &mut Job,
    ) -> Result<String, Error> {
        let tries = self.settings.tries.max(1);
        let (mut note, mut typed_any, mut n) = ("", false, 1);
        let (result, busy) = loop {
            let mut a = Attempt {
                receipted: n > 1,
                ..Default::default()
            };
            let result = match a.execute(self, cmd, job).await {
                // A refused first notice goes back to the item owner. Pane and
                // transcript failures before acquiring input use the no-send path.
                Err(e @ (Error::Delivery(_) | Error::WaitButtonUnavailable)) if n == 1 => return Err(e),
                Err(e) => Some(format!("沒送：{}", e.reason())),
                Ok(s) => s,
            };
            if let Some(restore) = a.restore {
                let svc = self.services.clone();
                note = tokio::task::spawn_blocking(move || restore.restore(&*svc))
                    .await
                    .unwrap_or(scope::WARN);
            }
            typed_any |= a.typed.is_some();
            if result.as_ref().is_none_or(|s| s.starts_with('✅') || n >= tries || !retry(s)) {
                break (result, a.busy);
            }
            self.again(n, result.as_deref().unwrap(), job).await;
            n += 1;
        };
        if let Some(ok) = result.as_deref().filter(|s| s.starts_with('✅')) {
            let main = self.io().main();
            let done = ok
                .strip_prefix("✅ 主對話已切換為 ")
                .filter(|v| !v.is_empty() && !v.contains(char::is_whitespace));
            if let (Some(done), Lookup::Found(m)) = (done, main) {
                let named = selection(done).unwrap_or_else(|| Selection {
                    id: done.into(),
                    default: false,
                });
                self.evidence.lock().await.switched = Some((m.pid, Observed::new(named, self.io().now(), Source::Command)));
            }
            let warning = write_error
                .map(|e| format!("（設定檔沒寫進去：{e}，重開後會回到原本的模型）"))
                .unwrap_or_default();
            return Ok(format!("{ok}{note}{warning}"));
        }
        let why = result
            .as_deref()
            .map(|s| reason(s).to_owned())
            .unwrap_or_else(|| format!("主對話等了 {}都沒起來", waited(self.settings.idle_ms)));
        if let Some(e) = write_error {
            return Ok(format!("沒換成：設定檔寫不進去（{e}），也沒辦法直接換：{why}{note}"));
        }
        if result.is_none() {
            return Ok(format!("{why}，已記下：開起來就用 {model}{note}"));
        }
        let tried = if n > 1 {
            format!("直接換 {n} 次都沒成功")
        } else {
            "直接換沒成功".into()
        };
        let suffix = if note.is_empty() { "。" } else { note };
        if busy {
            return Ok(format!(
                "已記下：{model}（之後重開也會用）。{tried}（{why}）；它還在跑這個回合，沒替它重開{suffix}"
            ));
        }
        if !typed_any {
            return Ok(format!("已記下：{model}（開起來就用）。{tried}（{why}），沒替它重開{suffix}"));
        }
        match job.hooks.restart().await {
            Err(e) => Ok(format!("已記下 {model}，{tried}（{why}），強制重開失敗：{e}{note}")),
            Ok(()) => Ok(format!("{tried}（{why}），已強制重開：開起來就用 {model}{note}")),
        }
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn failure_prefixes_and_nonretryable_messages() {
        for s in [
            "沒送：畫面上是x",
            "沒送：x",
            "沒清掉，畫面上是x",
            "沒換成：x",
            "/mcp 沒執行，畫面上是x",
        ] {
            assert_eq!(reason(s), "x");
        }
        assert_eq!(reason("/effort high 沒執行：x"), "/effort high 沒執行：x");
        for s in [
            SYNC_INPUT,
            "沒送：畫面上是輸入框已有文字",
            "模型代號無效",
            "主對話等了 1 秒都沒起來",
        ] {
            assert!(!retry(s));
        }
        assert_eq!(waited(1), "1 秒");
        assert_eq!(waited(90000), "2 分鐘");
    }
}
