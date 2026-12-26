//! Literal A33–36, A44 definitions, with receipt steps, take and deferred decisions enabled.
use super::*;
pub fn tools(kind: &str, form: bool) -> V {
    static DEFS: std::sync::OnceLock<V> = std::sync::OnceLock::new();
    let defs = DEFS.get_or_init(|| serde_json::from_str(SCHEMAS).unwrap());
    let mut out = list(&defs["base"]).to_vec();
    if kind == "mail" {
        out.extend_from_slice(list(&defs["mail"]))
    }
    out.push(defs["decision"].clone());
    if kind == "mail" {
        out.push(defs["card"].clone())
    }
    if form && has("reflex mail", kind) {
        out.push(defs["form"].clone())
    }
    out.push(defs["done"].clone());
    out.into()
}
const SCHEMAS: &str = r####"{
 "base": [
  {
   "name": "ledger_query",
   "description": "[read only] Look back in the agent's ledger (what the lanes handled, told Joey, promised, handed over). Use it to count or check history yourself, e.g. restarts of a service in the last 24 h: ledger_query(since=\"-24h\", text=\"restart <service>\") lists one \"restart <service>\" action for every restart a lane ran (the router writes it when the restart command is sent and settles it when its result comes back; a failed one says 沒有成功, one whose result never came back 結果不明); restarts done by the main or by hand are not in it, so also read the notices it lists. Filters: `text` (substring or regex), `since`, `kind`. No filter = the activity list (one line per event). A filtered answer ends with the per-kind counts; at most 30 entries, newest last. It writes nothing.",
   "inputSchema": {
    "type": "object",
    "properties": {
     "handoff": {
      "type": "string",
      "description": "Exact handoff id. Read the full original text and any corrections."
     },
     "since": {
      "type": "string",
      "description": "ISO time (2026-11-13T04:00:00Z) or relative (-4h, -30m, -24h, -2d); empty = from the start"
     },
     "kind": {
      "type": "string",
      "description": "action | commitment | escalation | memory_proposal | memory_decision | receipt | notify | fyi | stop; empty = any kind. An unknown kind returns the valid kinds plus a free-text match."
     },
     "text": {
      "type": "string",
      "description": "case-insensitive substring or regex over the entry text, lane, thread and refs; empty = any"
     }
    }
   }
  },
  {
   "name": "append_file",
   "description": "Add text at the END of a file the main declared for this (the files are listed in a lane's 〔車道資訊〕). path = that file's workspace-relative path; text = what to add, a line or a few (a line break is added). Nothing already in the file can be changed: Write, Edit and shell writes to these files are refused. For records and logs; not for memory, anchor files or settings.",
   "inputSchema": {
    "type": "object",
    "properties": {
     "path": {
      "type": "string"
     },
     "text": {
      "type": "string"
     }
    },
    "required": [
     "path",
     "text"
    ]
   }
  },
  {
   "name": "claim_file",
   "description": "Before you edit a file in the workspace, claim it (path, why). If another lane holds it, you are told who and since when: wait for it or hand the change to the main. Claims are released when your run ends.",
   "inputSchema": {
    "type": "object",
    "properties": {
     "path": {
      "type": "string"
     },
     "why": {
      "type": "string"
     }
    },
    "required": [
     "path",
     "why"
    ]
   }
  },
  {
   "name": "report_result",
   "description": "Fan-out tasks only: hand your result back to the synthesis (not to Joey). One call, the whole result.",
   "inputSchema": {
    "type": "object",
    "properties": {
     "text": {
      "type": "string"
     }
    },
    "required": [
     "text"
    ]
   }
  },
  {
   "name": "deliver_synthesis",
   "description": "Synthesis lane only: deliver the one conclusion to the main session. One call.",
   "inputSchema": {
    "type": "object",
    "properties": {
     "text": {
      "type": "string"
     }
    },
    "required": [
     "text"
    ]
   }
  },
  {
   "name": "curator_done",
   "description": "Curator lane only: you are done with the memory proposals; the write right returns to the main. summary = what you wrote, what you left as 建議刪除.",
   "inputSchema": {
    "type": "object",
    "properties": {
     "summary": {
      "type": "string"
     }
    },
    "required": [
     "summary"
    ]
   }
  },
  {
   "name": "notify_joey",
   "description": "Report a result to Joey in your conversation with him, once per event. Put the one line Joey needs first. The router decides whether it rings and how much of it he reads (by the kind of event and your outcome); your lane is prefixed automatically.",
   "inputSchema": {
    "type": "object",
    "properties": {
     "text": {
      "type": "string",
      "description": "Onsen 的文字預設是 markdown rich（GFM）：這裡寫的字存成 markdown，各個客戶端（Telegram、Onsen 的畫面）照樣畫出來，不用跳脫。常用的格式：`##`／`###` 標題分區塊；`-` 清單、`1.` 編號清單；**粗體** 標重點；`code` 放路徑、指令、名稱，```程式區塊``` 放多行的；> 引言；表格放要對照的資料（第一列 | a | b |、第二列 |---|---|、之後一列一筆）。段落、清單、表格、程式區塊之間都留空行，表格前後一定要各空一行。連結獨立一行、裸網址、前後不黏字或符號（不用 [文字](網址)）。"
     },
     "outcome": {
      "type": "string",
      "enum": [
       "normal",
       "changed",
       "failed",
       "needs_you"
      ],
      "description": "required. normal: nothing new (Joey reads your first line). changed: something changed (he reads it all). failed: it failed (he reads it all). needs_you: Joey has to decide or do something before this matter can move (it rings, the same as ask_joey)."
     },
     "service": {
      "type": "string",
      "description": "the service the line is about (e.g. btcc-api); empty when it is about no service"
     },
     "check": {
      "type": "string",
      "description": "what about it (e.g. health, latency, backup): with service, the matter. Joey gets one line per matter and outcome across events: a repeat is not sent"
     }
    },
    "required": [
     "text",
     "outcome"
    ]
   }
  },
  {
   "name": "reply_agent",
   "description": "For go/no-go or real-money decisions, use if_no_newer_from on calls and mail. Send to another agent as this agent, on one of the three lines (the agent-inbox rules). No line: the answer to the call that started this run goes back as a call (reply_to filled in); otherwise mail. line=mail: a letter in its mailbox, linked to the triggering call when addressed to its caller; fill to, title (50 chars: who, about what, what you want), ask (what it must do, answer or decide: one line), text; optional deadline, no_reply (it only needs to know). line=call: pushed into its session now, only when something breaks within the hour or someone is waiting for the result; fill to, because (what breaks or who waits: one line), text; answering a call: use its reply_to (a take run can link its own caller automatically; no because needed; the answer is no_reply). line=feed: a post on the wall that notifies nobody; fill title and text. thread and hop are attached to a call automatically.",
   "inputSchema": {
    "type": "object",
    "properties": {
     "line": {
      "type": "string",
      "enum": [
       "mail",
       "call",
       "feed"
      ],
      "description": "mail | call | feed. None: a call back when answering the call that started this run, else mail"
     },
     "to": {
      "type": "string",
      "description": "mail and call"
     },
     "title": {
      "type": "string",
      "description": "mail and feed, 50 chars"
     },
     "ask": {
      "type": "string",
      "description": "mail: required, one line"
     },
     "because": {
      "type": "string",
      "description": "call: required unless reply_to"
     },
     "text": {
      "type": "string",
      "description": "Onsen 的文字預設是 markdown rich（GFM）：這裡寫的字存成 markdown，各個客戶端（Telegram、Onsen 的畫面）照樣畫出來，不用跳脫。常用的格式：`##`／`###` 標題分區塊；`-` 清單、`1.` 編號清單；**粗體** 標重點；`code` 放路徑、指令、名稱，```程式區塊``` 放多行的；> 引言；表格放要對照的資料（第一列 | a | b |、第二列 |---|---|、之後一列一筆）。段落、清單、表格、程式區塊之間都留空行，表格前後一定要各空一行。連結獨立一行、裸網址、前後不黏字或符號（不用 [文字](網址)）。"
     },
     "reply_to": {
      "type": "string",
      "description": "call: optional reference to a specific call you answer"
     },
     "if_no_newer_from": {
      "anyOf": [
       {
        "type": "string"
       },
       {
        "type": "integer",
        "minimum": 1
       }
      ],
      "description": "對方寄來的訊息編號，或 seen（這條對話看過的最新一則）。有更新的訊息就不寄。"
     },
     "idempotency_key": {
      "type": "string",
      "minLength": 1,
      "maxLength": 200,
      "description": "限有 if_no_newer_from 的信。回應遺失時用同一個鍵重試同一封信，取得第一次的結果。"
     },
     "no_reply": {
      "type": "boolean",
      "description": "mail only"
     },
     "deadline": {
      "type": "string",
      "description": "mail only: ISO time or hours"
     },
     "touches": {
      "type": "array",
      "items": {
       "type": "string"
      },
      "description": "feed only"
     },
     "ref": {
      "type": "string",
      "description": "feed only"
     }
    },
    "required": [
     "text"
    ]
   }
  },
  {
   "name": "send_to_agent",
   "description": "For go/no-go or real-money decisions, use if_no_newer_from on calls and mail. Send to another agent as this agent, on one of the three lines (the agent-inbox rules). No line: the answer to the call that started this run goes back as a call (reply_to filled in); otherwise mail. line=mail: a letter in its mailbox, linked to the triggering call when addressed to its caller; fill to, title (50 chars: who, about what, what you want), ask (what it must do, answer or decide: one line), text; optional deadline, no_reply (it only needs to know). line=call: pushed into its session now, only when something breaks within the hour or someone is waiting for the result; fill to, because (what breaks or who waits: one line), text; answering a call: use its reply_to (a take run can link its own caller automatically; no because needed; the answer is no_reply). line=feed: a post on the wall that notifies nobody; fill title and text. thread and hop are attached to a call automatically.",
   "inputSchema": {
    "type": "object",
    "properties": {
     "line": {
      "type": "string",
      "enum": [
       "mail",
       "call",
       "feed"
      ],
      "description": "mail | call | feed. None: a call back when answering the call that started this run, else mail"
     },
     "to": {
      "type": "string",
      "description": "mail and call"
     },
     "title": {
      "type": "string",
      "description": "mail and feed, 50 chars"
     },
     "ask": {
      "type": "string",
      "description": "mail: required, one line"
     },
     "because": {
      "type": "string",
      "description": "call: required unless reply_to"
     },
     "text": {
      "type": "string",
      "description": "Onsen 的文字預設是 markdown rich（GFM）：這裡寫的字存成 markdown，各個客戶端（Telegram、Onsen 的畫面）照樣畫出來，不用跳脫。常用的格式：`##`／`###` 標題分區塊；`-` 清單、`1.` 編號清單；**粗體** 標重點；`code` 放路徑、指令、名稱，```程式區塊``` 放多行的；> 引言；表格放要對照的資料（第一列 | a | b |、第二列 |---|---|、之後一列一筆）。段落、清單、表格、程式區塊之間都留空行，表格前後一定要各空一行。連結獨立一行、裸網址、前後不黏字或符號（不用 [文字](網址)）。"
     },
     "reply_to": {
      "type": "string",
      "description": "call: optional reference to a specific call you answer"
     },
     "if_no_newer_from": {
      "anyOf": [
       {
        "type": "string"
       },
       {
        "type": "integer",
        "minimum": 1
       }
      ],
      "description": "對方寄來的訊息編號，或 seen（這條對話看過的最新一則）。有更新的訊息就不寄。"
     },
     "idempotency_key": {
      "type": "string",
      "minLength": 1,
      "maxLength": 200,
      "description": "限有 if_no_newer_from 的信。回應遺失時用同一個鍵重試同一封信，取得第一次的結果。"
     },
     "no_reply": {
      "type": "boolean",
      "description": "mail only"
     },
     "deadline": {
      "type": "string",
      "description": "mail only: ISO time or hours"
     },
     "touches": {
      "type": "array",
      "items": {
       "type": "string"
      },
      "description": "feed only"
     },
     "ref": {
      "type": "string",
      "description": "feed only"
     }
    },
    "required": [
     "text"
    ]
   }
  },
  {
   "name": "ledger_write",
   "description": "Append to the agent ledger. kind: action | commitment | memory_proposal | receipt.",
   "inputSchema": {
    "type": "object",
    "properties": {
     "kind": {
      "type": "string",
      "enum": [
       "action",
       "commitment",
       "memory_proposal",
       "receipt"
      ]
     },
     "text": {
      "type": "string"
     },
     "refs": {
      "type": "object"
     }
    },
    "required": [
     "kind",
     "text"
    ]
   }
  },
  {
   "name": "commitment",
   "description": "Record a promise: when you tell someone you will do or deliver something (or they ask for something by a time and you answer), record it as its own ledger kind `commitment` (who, what, by when). This is bookkeeping only; it does not give you the right to promise for the agent.",
   "inputSchema": {
    "type": "object",
    "properties": {
     "who": {
      "type": "string",
      "description": "to whom (name)"
     },
     "what": {
      "type": "string",
      "description": "what was promised"
     },
     "by": {
      "type": "string",
      "description": "by when (e.g. 明天 10:00 前); leave empty if no time was given"
     }
    },
    "required": [
     "who",
     "what"
    ]
   }
  },
  {
   "name": "followup",
   "description": "Schedule a follow-up check on this same thread. Use it when the task says to act only if a condition lasts a while, or to look again later: do not just end. `after_minutes` from now the router starts a follow-up lane on this thread with your note. Close this run as usual (notify_joey / receipt).",
   "inputSchema": {
    "type": "object",
    "properties": {
     "after_minutes": {
      "type": "number",
      "description": "minutes from now (1-240)"
     },
     "note": {
      "type": "string",
      "description": "what to check again, what to do if it still holds, the scheduler run_id if any"
     }
    },
    "required": [
     "after_minutes",
     "note"
    ]
   }
  },
  {
   "name": "ask_joey",
   "description": "Ask Joey to decide, or tell him something he must know now (critical, suspicious, beyond what you can fix and it cannot wait). Always rings, so use it once per event and say everything in that one message: what happened, what you found, what you did, what he must decide. The main reads it in its next digest; do NOT also hand it to the main.",
   "inputSchema": {
    "type": "object",
    "properties": {
     "text": {
      "type": "string",
      "description": "Onsen 的文字預設是 markdown rich（GFM）：這裡寫的字存成 markdown，各個客戶端（Telegram、Onsen 的畫面）照樣畫出來，不用跳脫。常用的格式：`##`／`###` 標題分區塊；`-` 清單、`1.` 編號清單；**粗體** 標重點；`code` 放路徑、指令、名稱，```程式區塊``` 放多行的；> 引言；表格放要對照的資料（第一列 | a | b |、第二列 |---|---|、之後一列一筆）。段落、清單、表格、程式區塊之間都留空行，表格前後一定要各空一行。連結獨立一行、裸網址、前後不黏字或符號（不用 [文字](網址)）。"
     },
     "outcome": {
      "type": "string",
      "enum": [
       "normal",
       "changed",
       "failed"
      ],
      "description": "normal (nothing new: Joey reads your first line), changed, or failed (he reads it all)"
     },
     "service": {
      "type": "string",
      "description": "the service the line is about (e.g. btcc-api); empty when it is about no service"
     },
     "check": {
      "type": "string",
      "description": "what about it (e.g. health, latency, backup): with service, the matter. Joey gets one line per matter and outcome across events: a repeat is not sent"
     }
    },
    "required": [
     "text"
    ]
   }
  },
  {
   "name": "watch",
   "description": "點名一位或多位成員看現況，沒填名字就看自己這一區。mine 看自己交辦的工作。detail 列出分身、佇列和工作，minutes 看指定成員或短代號最近的步驟。指定 who 或 mine 後可用 until 等候，也可在背景跑 `agent-watch wait <名字> --until done,stuck`，完成、卡住或離線時會叫醒你。context[:PCT] 等脈絡用量達門檻（預設 80%），compacted 等下一次壓縮，refused 等模型拒絕回覆。stuck 也包含模型拒絕。只等離線用 offline[:秒]（預設 90 秒沒回報）。shell 指令 agent-watch 用法同這個工具，加 --json 給程式讀。",
   "inputSchema": {
    "type": "object",
    "additionalProperties": false,
    "properties": {
     "who": {
      "anyOf": [
       {
        "type": "string"
       },
       {
        "type": "array",
        "items": {
         "type": "string"
        },
        "minItems": 1
       }
      ],
      "description": "成員代號、顯示名稱或暱稱，可一次指定多位"
     },
     "member": {
      "type": "string",
      "description": "who 的單一名稱別名"
     },
     "mine": {
      "type": "boolean"
     },
     "detail": {
      "type": "boolean"
     },
     "until": {
      "type": "string",
      "description": "等候條件，可用逗號並列"
     },
     "timeout": {
      "type": "string",
      "description": "等候長度，例如 20m"
     },
     "target": {
      "type": "string",
      "description": "搭配 minutes，填 main、原始 ID、大師#2 或 #2"
     },
     "minutes": {
      "type": "integer",
      "minimum": 1,
      "maximum": 30
     },
     "since": {
      "type": "string",
      "description": "一位成員的狀態變化，填 ISO 時間或 2h"
     },
     "only": {
      "enum": [
       "problems"
      ]
     },
     "changed": {
      "type": "boolean"
     },
     "limit": {
      "type": "integer",
      "minimum": 1,
      "default": 40
     },
     "format": {
      "enum": [
       "text",
       "json"
      ]
     }
    }
   }
  },
  {
   "name": "message",
   "description": "依編號讀一則 agent 通話、信件或交接的全文。可用 mesh 37042、#206874、mail-206874、btcc_msg_id 或交接編號。超過六萬字的下一頁用 part。",
   "inputSchema": {
    "type": "object",
    "required": [
     "id"
    ],
    "properties": {
     "id": {
      "anyOf": [
       {
        "type": "integer",
        "minimum": 1
       },
       {
        "type": "string"
       }
      ],
      "description": "畫面顯示的訊息編號"
     },
     "part": {
      "type": "integer",
      "minimum": 1,
      "description": "第幾部分，從 1 開始"
     }
    }
   }
  },
  {
   "name": "chat_history",
   "description": "查之前講過什麼：你和 Joey 在這裡的每一則問答（他說的、你回的、分身推的）都在 Onsen。不帶參數是最新 20 則。用 since／until 選時間，from 或 direction 選誰說的，q 搜內容（| 表示任一詞，% 和 _ 按字面比對，空白回 400），id 取某一則全文（標籤上的 message_id 用純數字或 tg:N，清單上的 Onsen 編號用 #N）。用 ids 或 id_range 選多則，full=true 看全文，export=md 匯出 Markdown。主管或稽核可用 agent 指定多位成員或用 scope=subordinates 查下屬。Codex 或腳本用 `onsen-history`，參數同名加 --，加 --json 給程式讀。這裡只有講過的話；你做了什麼（工具呼叫、改了哪些檔、指令的輸出）不在這裡，在 session 紀錄（~/.claude/projects/<工作區>/<session 編號>.jsonl）。先查這裡，查不到才去翻 session 紀錄。不用請 Joey 再貼一次。",
   "inputSchema": {
    "type": "object",
    "properties": {
     "limit": {
      "type": "integer",
      "minimum": 1,
      "maximum": 200,
      "description": "幾則（預設 20，指定 ids 或 id_range 時預設 200，最多 200）"
     },
     "since": {
      "type": "string",
      "description": "從什麼時候起：ISO 時間，或往回算的相對時間（30m、2h、3d）"
     },
     "until": {
      "type": "string",
      "description": "到什麼時候：ISO 時間或相對時間"
     },
     "q": {
      "type": "string",
      "description": "用 | 分隔多個詞，符合任一詞即可，例如 平均價|區間。% 和 _ 按字面比對，空白回 400"
     },
     "id": {
      "type": "string",
      "description": "3114 或 tg:3114 查指定聊天的 message_id，#47192 查 Onsen 編號（也接受 onsen:N、form-N）"
     },
     "chat": {
      "type": "string",
      "description": "哪個聊天（標籤上的 chat_id）；不填 = 你和 Joey 的私訊"
     },
     "agent": {
      "type": "string",
      "description": "要查詢的成員代號，可用逗號分隔，例如 kot,sandwich-duke。每一位都要有權限"
     },
     "scope": {
      "type": "string",
      "enum": [
       "subordinates"
      ],
      "description": "主管查直屬成員，稽核查其他成員。與 agent 擇一"
     },
     "from": {
      "type": "string",
      "description": "誰說的，例如 joey 或 kot（含分身）"
     },
     "direction": {
      "type": "string",
      "enum": [
       "in",
       "out"
      ],
      "description": "相對於各段對話的成員，in 收到、out 送出"
     },
     "ids": {
      "type": "string",
      "description": "多則編號以逗號分隔，例如 6402,tg:6420,#209031。id、ids、id_range 擇一"
     },
     "id_range": {
      "type": "string",
      "description": "同一種編號，含兩端。例如 6398-6476、tg:6398-tg:6476 或 #100-#120"
     },
     "full": {
      "type": "boolean",
      "description": "清單顯示全文。超過 2 MiB 時會列出省略的則數"
     },
     "export": {
      "type": "string",
      "enum": [
       "md"
      ],
      "description": "一份 Markdown，含對話、編號、台北時間、回覆對象首行與全文"
     },
     "before": {
      "type": "integer",
      "minimum": 1,
      "description": "往前翻，填上一頁最舊一則的 Onsen 數字編號"
     }
    }
   }
  },
  {
   "name": "handoff_main",
   "description": "Hand this work to the main session (a promise on behalf of the agent, an irreversible action, something that needs the main's context or tools). Set urgency explicitly. The main takes over and reports to Joey. Do NOT notify Joey about it yourself.",
   "inputSchema": {
    "type": "object",
    "properties": {
     "text": {
      "type": "string",
      "description": "everything the main needs: who asked what (ids, exact text), what you found, what is left to do"
     },
     "urgency": {
      "type": "string",
      "enum": [
       "now",
       "can_wait"
      ],
      "description": "Required. Use now for human messages, Calls, alerts, halts, 【特急】, deadlines within an hour, failures, stuck or timed-out runs, real money, someone waiting or uncertainty, even for mail or feed. Use can_wait for routine deliveries, time confirmations, ordinary mail, feed and successful runs. The router always honors now."
     },
     "deadline": {
      "type": "string",
      "description": "The actual deadline, as ISO 8601 with time zone, if known."
     },
     "peer": {
      "type": "string",
      "description": "Peer responsible for the object, same across an alert, call and watch."
     },
     "key": {
      "type": "string",
      "description": "Stable object key shared by those sources, e.g. ticket, mail id, incident or Item id. Do not use the lane thread."
     },
     "source": {
      "type": "string",
      "description": "Which source observed this, e.g. alert, trader call, own watch."
     }
    },
    "required": [
     "text",
     "urgency"
    ]
   }
  },
  {
   "name": "receipt",
   "description": "Closing report of a lane run, and the execution receipt of a scheduled routine ([scheduled][...][run:N]; pass run_id then). outcome: nothing-to-do | done | failed. Fill happened / did / promised / needs_main, each ONE concrete line (ids, numbers, names, times; the exact text sent to a peer; \"無\" when nothing): they are your part of the main's digest. summary (one line) still works as the fallback. List each step of the instruction in steps, in its order (a scheduled routine's numbered steps, or each thing you were asked to do), with done true or false: a step you did not do, or whose write or command was refused, is done false. With any step not done the outcome cannot be done (nor ok / normal): hand the steps not done to the main with handoff_main first (then this receipt goes through, the steps as they are), or file the run as partly done (部分完成), which is outcome failed (the scheduler records failed) with the steps not done in did. Name call_id for a peer. Use run_id or call_id for a schedule, including a receipt this lane owes from an earlier turn. An unnumbered receipt requires exactly one schedule in this turn.",
   "inputSchema": {
    "type": "object",
    "properties": {
     "run_id": {
      "type": "string"
     },
     "outcome": {
      "type": "string"
     },
     "summary": {
      "type": "string"
     },
     "happened": {
      "type": "string",
      "description": "what happened (the event and what you found)"
     },
     "did": {
      "type": "string",
      "description": "what you did and the result of each action"
     },
     "promised": {
      "type": "string",
      "description": "what was promised to whom, by when (or 無)"
     },
     "needs_main": {
      "type": "string",
      "description": "what still needs the main (or 無)"
     },
     "steps": {
      "type": "array",
      "description": "each step of the instruction, in order: { step: what it was, done: true | false, note: what happened or why not }",
      "items": {
       "type": "object",
       "properties": {
        "step": {
         "type": "string"
        },
        "done": {
         "type": "boolean"
        },
        "note": {
         "type": "string"
        }
       },
       "required": [
        "step",
        "done"
       ]
      }
     },
     "call_id": {
      "type": "string"
     }
    },
    "required": [
     "outcome"
    ]
   }
  }
 ],
 "mail": [
  {
   "name": "mailbox_list",
   "description": "看信箱清單，一封一行，不含內容；看清單不算讀。",
   "inputSchema": {
    "type": "object",
    "properties": {}
   }
  },
  {
   "name": "mailbox_open",
   "description": "打開一封信讀全文；打開就算已讀，寄的人看得到。",
   "inputSchema": {
    "type": "object",
    "required": [
     "id"
    ],
    "properties": {
     "id": {
      "type": "integer",
      "description": "信的編號"
     }
    }
   }
  },
  {
   "name": "mailbox_check",
   "description": "勾掉一封信，從清單收起來；不代表事情做完。",
   "inputSchema": {
    "type": "object",
    "required": [
     "id"
    ],
    "properties": {
     "id": {
      "type": "integer"
     }
    }
   }
  },
  {
   "name": "mailbox_reply",
   "description": "回信給原寄件人，自動連到原信、自動標不用回。",
   "inputSchema": {
    "type": "object",
    "required": [
     "id",
     "body"
    ],
    "properties": {
     "id": {
      "type": "integer",
      "description": "要回的那封信的編號"
     },
     "if_no_newer_from": {
      "anyOf": [
       {
        "type": "string"
       },
       {
        "type": "integer",
        "minimum": 1
       }
      ],
      "description": "對方寄來的訊息編號，或 seen（這條對話看過的最新一則）。有更新的訊息就不寄。"
     },
     "idempotency_key": {
      "type": "string",
      "minLength": 1,
      "maxLength": 200,
      "description": "限有 if_no_newer_from 的信。回應遺失時用同一個鍵重試同一封信，取得第一次的結果。"
     },
     "body": {
      "type": "string",
      "description": "內容。最多 3500 字。Onsen 的文字預設是 markdown rich（GFM）：這裡寫的字存成 markdown，各個客戶端（Telegram、Onsen 的畫面）照樣畫出來，不用跳脫。常用的格式：`##`／`###` 標題分區塊；`-` 清單、`1.` 編號清單；**粗體** 標重點；`code` 放路徑、指令、名稱，```程式區塊``` 放多行的；> 引言；表格放要對照的資料（第一列 | a | b |、第二列 |---|---|、之後一列一筆）。段落、清單、表格、程式區塊之間都留空行，表格前後一定要各空一行。連結獨立一行、裸網址、前後不黏字或符號（不用 [文字](網址)）。"
     },
     "title": {
      "type": "string",
      "description": "選填：標題（50 字內，超過會自動截短）；沒填是「回覆：原標題」"
     }
    }
   }
  }
 ],
 "decision": {
  "name": "decide_later",
  "description": "把一件要主線決定的事放進主線的信箱（附決定卡），主線回決定後交回你這條線接著做。同一件事只開一次（ref）。",
  "inputSchema": {
   "type": "object",
   "required": [
    "title",
    "card"
   ],
   "properties": {
    "title": {
     "type": "string",
     "description": "50 字內：誰、對什麼、要主線決定什麼"
    },
    "card": {
     "type": "object",
     "required": [
      "decide",
      "recommend"
     ],
     "properties": {
      "decide": {
       "type": "string",
       "description": "要主線決定什麼，一句"
      },
      "deadline": {
       "type": "string",
       "description": "選填：決定的期限，ISO-8601 或「幾小時後」；沒填＝分身的件 1 小時、同事的信照信的期限"
      },
      "facts": {
       "type": "string",
       "description": "關鍵事實與出處；長的寫成檔，這裡放檔案位置"
      },
      "recommend": {
       "type": "string",
       "description": "你的建議，一句"
      },
      "basis": {
       "type": "string",
       "description": "建議的根據"
      },
      "then": {
       "type": "string",
       "description": "主線說好之後你會做什麼"
      },
      "no_reply": {
       "type": "boolean",
       "description": "照卡做完不用回原寄件人"
      }
     }
    },
    "deadline": {
     "type": "string",
     "description": "選填：期限，ISO-8601 或「幾小時後」；沒填是 1 小時"
    },
    "urgent_because": {
     "type": "string",
     "description": "選填。等不起才填：什麼會壞、誰在等（一句）。填了＝現在叫醒主線。不填＝等得起：不叫醒主線，它下一次醒來時在摘要看到這一件，快到期才單獨叫它。"
    }
   }
  }
 },
 "card": {
  "name": "mailbox_card",
  "description": "在一封要主線決定的同事來信上附決定卡。每封只能附一張；寄件人看到的狀態不會因此多任何字。",
  "inputSchema": {
   "type": "object",
   "required": [
    "id",
    "card"
   ],
   "properties": {
    "id": {
     "type": "integer",
     "description": "信的編號"
    },
    "card": {
     "type": "object",
     "required": [
      "decide",
      "recommend"
     ],
     "properties": {
      "decide": {
       "type": "string",
       "description": "要主線決定什麼，一句"
      },
      "deadline": {
       "type": "string",
       "description": "選填：決定的期限，ISO-8601 或「幾小時後」；沒填＝分身的件 1 小時、同事的信照信的期限"
      },
      "facts": {
       "type": "string",
       "description": "關鍵事實與出處；長的寫成檔，這裡放檔案位置"
      },
      "recommend": {
       "type": "string",
       "description": "你的建議，一句"
      },
      "basis": {
       "type": "string",
       "description": "建議的根據"
      },
      "then": {
       "type": "string",
       "description": "主線說好之後你會做什麼"
      },
      "no_reply": {
       "type": "boolean",
       "description": "照卡做完不用回原寄件人"
      }
     }
    },
    "urgent_because": {
     "type": "string",
     "description": "選填。等不起才填：什麼會壞、誰在等（一句）。填了＝現在叫醒主線。不填＝等得起：不叫醒主線，它下一次醒來時在摘要看到這一件，快到期才單獨叫它。"
    }
   }
  }
 },
 "form": {
  "name": "form_close",
  "description": "關掉你發給 Joey 的一張表單：他用別的方式回了，或這件事不用他定了。關了它就不再列在他的『等你決定』；他之後點舊連結會看到『這一題已經關了』。給 `id`，或給 `url`（關那一頁最新、還開著的那一筆）；`reason` 寫一句為什麼關。只關得了自己發的。",
  "inputSchema": {
   "type": "object",
   "properties": {
    "id": {
     "type": "number",
     "description": "the form id (Onsen)"
    },
    "url": {
     "type": "string",
     "description": "the page url as you sent it"
    },
    "reason": {
     "type": "string",
     "description": "why it is closed (optional)"
    }
   }
  }
 },
 "done": {
  "name": "commitment_done",
  "description": "Mark a promise done using the id returned by commitment. A completed promise stops waiting for its deadline.",
  "inputSchema": {
   "type": "object",
   "properties": {
    "commitment_id": {
     "type": "string"
    },
    "note": {
     "type": "string",
     "description": "what was done (one line, optional)"
    }
   },
   "required": [
    "commitment_id"
   ]
  }
 }
}
"####;
