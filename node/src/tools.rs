//! The tools an agent's Claude Code sees on its MCP connection.

use serde_json::{json, Value};

use crate::http::Node;

pub fn list() -> Value {
    json!([{
        "name": "watch_keep",
        "description": "交給常駐程式監看：清空對話、重開主線或換帳號後繼續，常駐程式換版也不會斷。action=start 填 name 和 command；action=list 列出執行中項目；action=stop 加 id 停止。結束時收到一次退出碼和最後 12 行輸出。",
        "inputSchema": {
            "type": "object",
            "additionalProperties": false,
            "properties": {
                "action": { "type": "string", "enum": ["start", "list", "stop"], "default": "start" },
                "name": { "type": "string", "maxLength": 60 },
                "command": { "type": "string" },
                "timeout": { "type": "string", "description": "秒數或 20m、24h、7d。預設 24h，最長 7d" },
                "id": { "type": "string" }
            }
        }
    }])
}

pub async fn call(node: &Node, agent: &str, name: &str, args: &Value) -> Result<String, String> {
    match name {
        "watch_keep" => watch_keep(node, agent, args).await,
        _ => Err(format!("沒有這個工具：{name}")),
    }
}

async fn watch_keep(node: &Node, agent: &str, args: &Value) -> Result<String, String> {
    match args["action"].as_str().unwrap_or("start") {
        "list" => Ok(json!(node.watches.list(agent).await.map_err(|e| e.to_string())?).to_string()),
        "stop" => {
            let id = args["id"].as_str().ok_or("stop 要填 id")?;
            if node.watches.stop(agent, id) { Ok(format!("已要求停止 {id}，結束時會收到結果。")) } else { Err(format!("找不到這個執行中的 watch_keep id：{id}")) }
        }
        "start" => {
            let name = args["name"].as_str().filter(|s| !s.trim().is_empty()).ok_or("start 要填 name")?;
            let command = args["command"].as_str().filter(|s| !s.trim().is_empty()).ok_or("start 要填 command")?;
            let secs = seconds(args["timeout"].as_str().unwrap_or("24h")).ok_or("timeout 寫成秒數或 20m、24h、7d，最長 7d")?;
            let id = node.watches.run(agent, node.workspace(agent), name, command, secs).await.map_err(|e| e.to_string())?;
            Ok(json!({ "id": id, "name": name, "state": "running", "timeout_seconds": secs }).to_string())
        }
        other => Err(format!("action 只有 start、list、stop，不是 {other}")),
    }
}

/// "90", "20m", "24h", "7d" → seconds, at most seven days.
fn seconds(text: &str) -> Option<u64> {
    let text = text.trim();
    let (digits, unit) = match text.chars().last()? {
        's' => (&text[..text.len() - 1], 1),
        'm' => (&text[..text.len() - 1], 60),
        'h' => (&text[..text.len() - 1], 3600),
        'd' => (&text[..text.len() - 1], 86400),
        _ => (text, 1),
    };
    let secs = digits.parse::<u64>().ok()?.checked_mul(unit)?;
    (1..=7 * 86400).contains(&secs).then_some(secs)
}

#[cfg(test)]
mod tests {
    #[test]
    fn timeouts() {
        assert_eq!(super::seconds("90"), Some(90));
        assert_eq!(super::seconds("20m"), Some(1200));
        assert_eq!(super::seconds("7d"), Some(604800));
        assert_eq!(super::seconds("8d"), None);
        assert_eq!(super::seconds("0"), None);
    }
}
