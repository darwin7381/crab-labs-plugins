# Nestor「Onsen 要補的監控能力」逐件分層（查證稿）

查證時間 2026-12-10 約 04:30Z。全部只讀。頁面全文存在 `Nestor 頁全文副本（Chiron knowledge/onsen-needs-20261210/nestor-onsen-needs.md）`（TKG documents.info，updatedAt 2026-12-10T03:35:58Z）。

讀的程式版本：

* Onsen：本機 clone `~/cc-workspaces/claude-epeius/repos/fleet-core` 的 `origin/main`，等於正式機 `/healthz` 回的 0.42.8
* 連接器：telegram-http 1.59.45 快取
* usage wall：`usage_wall.py`（JCS）

## 0. 先看這條：頁上的日期標錯了一天

頁上寫「12-10 22:5xZ」的事，其實發生在 **2026-12-09 22:5xZ UTC**（台北是 12-10 早上）。

* usage-wall.log 的 enter 是 `2026-12-09T22:50:57Z`
* Joey 9490 的 ts 是 `2026-12-09T23:01:09Z`

「12-11 03:27Z」其實是 **2026-12-10T03:27:16Z**。查 log 時用 UTC 日期。

## 1. Joey 兩則原文（一字不改，出自 nestor session jsonl 的 `<channel>`）

**nestor:8317**

* ts：`2026-12-08T10:52:36.000Z`
* 檔：`44de0c92-7e4a-4997-9064-2441a4af8210.jsonl`
* 這則回覆的是 bot 的 8315
* 本文前面有系統附的〔車道摘要〕和〔信箱〕兩段，那兩段不是 Joey 的字。Joey 的字是：

> 那就趕快吧
>
> 然後趕緊解決他嗎欺騙你時間的問題，他們的子 agent 可能又集體在等待耍廢卡時間的問題吧
>
> 這部分如果有什麼機制是Onsen看不到的請弄一頁集合不斷補充希望Onsen 補足的功能，以後你監控這些子 agent和整個團隊的工作狀態甚至最近的講話 Onsen 都必須完美支持成為最強的全能後盾機制系統，以這個前提不斷在那一頁寫需求，之後我們會給Chiron 要求他們對 Onsen 補足這些能力和功能

**nestor:9490**

* ts：`2026-12-09T23:01:09.000Z`（台北 12-10 07:01）
* 檔：`ab63f811-9b23-4cfa-9503-69b307d8f4a3.jsonl`

> 還有你為何一直帶著三個子 agent？你到底有沒有要求自己
>
> * 禁止犯人類估時大忌
> * 用 Onsen 好好看好子 agent狀況確保他們不謊報不無意義空等或者無意義浪費（有意義好好做事花 token可以，但耍廢的你得進化你和你的下屬甚至他們對他們的子 agent的管理能力）
> * 有一頁搜集對 Onsen 系統的建議和功能需求，他還在Beta中很多你想查的什麼的他肯定還不夠足，上列無法讓你做好的或更有效監控或者少了什麼數據的都該有個集合頁持續累積，甚至有案例狀況的訊息編號，我們今天中午一併提交需求啊

頁首引的兩句跟原文對得上（頁上的 9490 是摘句）。

## 2. 負責人查詢的原樣輸出（下面各件引用）

| 指令  | 輸出  |
|-----|-----|
| `owner onsen`／`Onsen` | (no owner registered)。另有兩處寫明：fleet-core README:58 寫「maintainer：Epeius」；ORG-CHART §2「艦隊建造分工線」寫「agent 之間怎麼通訊、協作、被叫醒、被看見、被管理的機制…＝Epeius」 |
| `owner telegram-http` | `sonn ← service:telegram-http`：bug、相容性、日常維護＝Sonn；新能力與大型升級＝Epeius |
| `owner 車道`／`lanes` | (no owner registered)。車道是 telegram-http 裡的 `lanes*.ts` |
| `owner usage`／`用量`／`usage-wall` | (no owner registered)。`usage_wall.py` 的 docstring 寫 WO-120／WO-198（Chiron），任務說明也寫 Chiron 管 |
| `owner 額度` | `joey ← role:quota`（額度是 Joey 的資源決定；只管額度本身，不管 keeper） |
| `owner hook`／`harness` | `chiron ← role:harness`（hook 正確性）；`epeius ← role:fleet-mechanism` |
| `owner mesh` | `chiron ← role:mesh-security`；`epeius ← role:fleet-mechanism`；`chiron ← role:harness` |
| `owner 警報` | `hephaestus ← service:alert-dispatcher`；`hephaestus ← machine:*`。machine:\* 的 scope 寫「agent 自己的 LaunchAgent／cron／設定檔／程式目錄…＝那隻 agent 自己做」 |
| `owner 排程` | `sonn ← service:btcc-scheduler` |
| `owner Jev` | `aegis ← resource:typesafe`（只管金鑰） |

ORG-CHART §2「艦隊建造分工線」原文：「既有 hook 的正確性與觸發語義＝Chiron，動觸發寬度先過 Joey…凡會改變 hook 擋什麼的設計一律先過 Joey」。這一條跟第 10、44、48 件有關。

ORG-CHART §2「交易台分工線」寫 Nestor 的職責包含「讀 Joey 跟交易員的對話與他們的產出」。這一條跟第 8、12 件有關。

## 3. 總表（18 件，加上 42–49 裡不在 18 件內的 44、45、48）

| \#  | 需求（一句） | 頁上條目 | 主要層 | 負責人 | 現有  | 大小  |
|-----|--------|------|-----|-----|-----|-----|
| 1   | 受限能跑後自動解除、放行佇列、通知主管 | 15、16 | usage wall keeper＋車道扣件（telegram-http） | Chiron（keeper）；Sonn／Epeius（扣件） | 每分鐘探測、ok_turn 清除；通知只在 WO-212 走領成員有 | M   |
| 2   | 每支子 agent 一列 | 1（3） | 連接器（計數）＋Onsen（schema、網頁） | Sonn／Epeius；Epeius | 只有數量＋前 2 隻的描述和最後動作 | M   |
| 3   | 重開時死掉的背景程式列出、推通知 | 18   | Claude Code 本身（會殺背景 shell）＋agent 自己的做法＋連接器／Onsen（通知） | Nestor 自己（常駐改 launchd）；Sonn／Epeius（通知） | Onsen 只有 shells 數量 | S（通知）／M（登記自動重開） |
| 4   | 成員狀態歷史 | 17（23） | Onsen | Epeius | member_status 表只在狀態改變時寫；`/status?history≤200`，只給本人和稽核 | S–M |
| 5   | 關掉的線不吞訊息 | 8（14 尾、32、47） | 車道（telegram-http lanes.ts） | Sonn／Epeius | 關線後只記帳本、不投遞；寄件端回 delivered | M   |
| 6   | 交辦時刻記成承諾、到點推主管、列同類實際分鐘 | 2、12 | 車道（承諾）＋Onsen（item deadline） | Sonn／Epeius；Epeius | commitment 工具到點只響 Joey；Onsen 逾時通知只給走領成員的 waiter | M–L |
| 7   | 佇列看得到內容、最舊年齡、Joey／GO 標紅 | 5（38） | 連接器（計數）＋Onsen | Sonn／Epeius；Epeius | 只有 pending／unread_by_member 兩個數 | M   |
| 8   | 主管唯讀讀下屬和 Joey 的對話 | 6    | Onsen 讀取權限 | Epeius（程式／設定）；誰定權限沒查到 | 稽核名單、`/said` 已有，nestor 不在名單 | S（設定）／M（照團隊給權限） |
| 9   | 主線受限時車道說實話 | 21   | 車道（interimText） | Sonn／Epeius | 固定寫「主線會在 now+30 分前回你」 | S   |
| 10  | lanes_list 只列活的；回覆檢查擋下時說哪一句 | 19、20 | 車道工具＋main hook | Sonn／Epeius；Chiron（hook 語義，動擋什麼先過 Joey） | 無篩選；擋下時列摘要件，不列回覆句子 | S   |
| 11  | Joey 原話對照查得到、不查錯 | 24（33c） | Chiron 的 harness hook（`authority_hook.py`＋`joey_quote.py`） | Chiron | 只讀本機最新 12 個 session 檔 | S–M |
| 12  | 交易員讀得到 Joey 在主管對話裡講自己線的話 | 25   | Onsen 讀取權限 | 同第 8 件 | 同第 8 件 | S／M |
| 13  | 成員列顯示最近一件有時刻的交辦、開工沒 | 34   | Onsen＋車道承諾資料 | Epeius；Sonn | 沒有  | M–L |
| 14  | 承諾帶編號、能改期；分流器套話、純交件不算承諾 | 35、36、41（46） | 車道（ledger、interim） | Sonn／Epeius | 帳本列不顯示 id；interim 一律記一筆承諾 | S   |
| 15  | 回有時刻交辦的信當交件交主線 | 40   | 車道讀信線（提示詞＋喚醒規則） | Sonn／Epeius；Chiron（字） | 讀信線提示詞的「純知會勾掉」 | S–M |
| 16  | 交接不截斷  | 42（49、7、27） | 車道 handToMain | Sonn／Epeius | 1000 字硬切、不標；帳本 600 字 | S   |
| 17  | 送 GO 前看得到對方 60 秒內寄來、還沒交到的 | 43   | 連接器＋Onsen | Epeius | 沒有  | M   |
| 18  | 沒投遞不回 delivered；新呼叫不歸舊線 | 47   | 車道＋寄件工具 | Sonn／Epeius | 同第 5 件 | M（跟第 5 件一起） |
| 44  | 回覆檢查把答應過 Joey 的回報當轉述擋下 | 44   | main hook（digest_relay_check） | Chiron（hook 語義）；Sonn／Epeius（程式） | 不讀主線自己的承諾；同 id 重複列 | S   |
| 45  | 已勾掉的信，交接清單還列「等你決定」 | 45   | 車道摘要 | Sonn／Epeius | 清單取自分流器的記憶，不是讀信箱 | S   |
| 48  | 送出檢查把「先不帶金額」判成「對 Joey 隱瞞」 | 48   | 車道 K2 peer-disclosure 檢查（Jev） | Chiron（範圍是 WO-140 定的）；Sonn／Epeius | 擋下時說是哪一題，不說哪一句 | S   |

大小：S＝一處小改，M＝一個功能，L＝新子系統。是粗估。

## 4. 逐件細節（已證／推測分開）

### 1｜用量受限能跑後不自己解除（頁 15、16）

案例（頁上）：

* 「12-10 22:50:57Z 大師撞 Fable 上限…22:56:57Z session 重開…Onsen 仍掛 blocker usage_limit（since 22:57:01Z、until 12-16T19:00Z）…23:04:23Z 我在它的畫面上直接打一行字…23:05:47Z 紀錄才寫 clear（cleared_by ok_turn）」
* 「12-07 13:52Z…14:49Z Joey nestor:7671」

**已證**（日期實為 12-09）：

* `~/.claude/usage-wall/usage-wall.log` 依序：
  * `22:50:57Z enter sandwich-master`
  * 22:51:08 到 23:04:46 每約 63 秒一次 `probe model=claude-fable-5-2 outcome=walled`，回應文字 "429 You've hit your Fable limit · resets **Dec 16 at 3pm**"
  * `23:05:47Z clear cleared_by=ok_turn via=transcript`
* 大師主 transcript `948e518f-095e-4580-bfff-ef32649bd947.jsonl`：
  * `22:50:57.622Z` synthetic 寫 "You've hit your Fable limit · resets **Dec 17 at 3am**"
  * `22:52:19Z` task-notification：3 支子 agent、5 支以上 shell stopped
  * `22:57:00Z` synthetic "No response requested."
  * `23:04:23Z` Nestor 打進畫面的那一行
  * `23:04:49Z` assistant 在 **claude-fable-5-2 上成功**回應
* 程式：
  * keeper 只靠兩條路清除：真的回合結束（ok_turn）或探測成功（probe_retry）（`usage_wall.py` docstring）
  * 探測用 `~/.claude/settings.json` 的 `CLAUDE_CODE_OAUTH_TOKEN`（`usage_wall.py:575-579`）
  * 車道在牆裡把件扣著：`lanes.ts:921` 回 `'held:wall'`
* 12-10 03:27Z 那一次：
  * `03:33:20Z probe claude-opus-5-5 ok` 清掉 nestor
  * 03:34:26Z 起探測的重置文字從 "Dec 16 at 3pm" 變成 "Dec 17 at 3am"（settings.json 的帳號在這時換了）
  * `03:36:32Z` 大師由 probe_retry（opus）清除。這一次 keeper 自己清了，約 6–9 分鐘。

**推測**：

* 22:5x 那一次，探測用的帳號跟大師 session 用的帳號不一樣：
  * 兩邊 Fable 的重置時間不同
  * 23:04:4x 同一分鐘，探測回 429，session 自己的 Fable 呼叫成功
* 所以探測永遠清不掉；件被扣著，就不會有回合，ok_turn 也就清不掉。形成一個只有人工打字才解得開的循環。
* 頁上說「探測一直打 Fable…不是固定打某一個模型」。紀錄顯示 session 當時用的也是 claude-fable-5-2，模型其實對得上，對不上的是帳號。
* 22:56:57Z 為什麼重開：沒查到。

**通知主管**：

* Onsen `onsen_notices.py` 有 `cannot_move`「⚠️ 你的事在等，目前動不了」，送給 waiter（等這件的人）。只套用在走領（take）成員的 Item（WO-212 §4b）。
* Onsen members 沒有主管關係欄位（`reports_to`／supervisor grep 沒有）。
* 依定錨檔，12-01 時走領的只有 chiron、lab-relay。現況沒查。

### 2｜每支子 agent 一列（頁 1，及 3）

案例：

* 「12-10 Joey nestor:9490（23:01Z）問『你為何一直帶著三個子 agent？』…Onsen 給我的只有 background.agents 一個數」
* 「大師的四支助手（s1216–s1219）22:51Z 撞上限全死…（mesh 33954）」

**已有**：

* 連接器 `background-agents.ts:131-150` 從主 transcript 算出派出、還沒交回的子 agent。數量給全部，`agent_details`（description、last_activity_at）只給前 2 隻（`if (agent_details.length === 2) break`）。
* 置頂字 `onsen-visible.ts:108-121`，超過兩隻寫「等 N 隻」。
* Onsen 的 `v1_status.clean_agent_details` 收這兩個欄位。
* 1.59.20（11-28）上線，見 `knowledge/agent-state-20261125/ANCHOR.md`。

**沒有**：模型、開始時間、上一個工具和時間、逐支狀態（撞牆、被停）、用量、逐支歷史、撞牆的通知。

**已證**：數量從「現在的主 transcript」算。主線重開、換 transcript 之後就從新的算，所以 Nestor 說「重開之後這個數歸零、查不到」，跟程式對得上。

### 3｜重開或換帳號時背景程式全滅（頁 18）

案例：

* 「22:56Z 我 21 支真錢線看門全死」
* 「12-11 03:27Z…23 支看門全斷…EVAA 真錢線無人看 7 分鐘」

**已證**：

* Nestor transcript `ab63f811…`：
  * `2026-12-09T22:55:49Z`：`<summary>20 background shell command tasks didn't finish before the previous session ended…`（task id b…，`__orphan_summary__:shell`）
  * `2026-12-10T03:32:27Z`：`23 background shell command tasks…`
* 這些是 Claude Code 的背景 Bash 工作，session 結束時由 Claude Code 自己收掉。這是 Anthropic 的行為，我們改不了。

**已有**：Onsen observation 有 `background.shells` 數量（`screen-status.ts:44/76`，從畫面讀）。沒有逐支清單，數量掉成 0 也沒有通知。

**層**：

* 根在 agent 自己的做法：真錢線看門用 Claude Code 背景 shell 跑，不是 launchd。依 `owner 警報` 的 machine:\* scope，自己的 LaunchAgent 歸 agent 自己；WO-118（Body Tracker 改 launchd）是同類先例。
* Onsen／連接器能補的只有「數量掉了要推通知」。

### 4｜成員狀態歷史（頁 17、23）

**已有**：

* Onsen 表 `member_status`（`onsen.py:199`，註解寫「history」）。只在狀態改變時寫一列（`onsen3.py:338-342`，`if changed`）。同一個狀態裡子 agent 數、佇列數的變化不留。
* `GET /api/onsen/status?agent=X&history=N`（N≤200，新到舊，不能指定時間範圍；`onsen3.py:395-435`）。
* 誰能讀：
  * `/status` 經 `_may_read`（`onsen.py:572`），只給本人、稽核名單（ONSEN_AUDITORS 預設 chiron,epeius）、網頁登入的人
  * v1 `/members/{name}/records` 只給本人、owner、稽核角色（`onsen_v1_members.py:743-760`）
  * `member_observations` 只留最新一份

**沒有**：時間範圍查詢、「X 到 Y 誰閒超過 5 分」、主管讀下屬的歷史。

### 5 與 18｜關掉的對話線吞訊息；沒投遞卻回 delivered（頁 8、14 尾、32、47）

案例（頁上）：

* 「12-10 22:05–22:13Z Plutus、Kairos 各三則交件被吞」
* 「01:57Z 我給馬保國一則新的呼叫…歸到…nestor#t-cc8967…我這邊顯示的是 delivered…mesh 34483」
* 「Plutus #206546…22:12Z」

**已證**（`lanes.ts`）：

* `HOP_LIMIT = Number(process.env.LANES_HOP_LIMIT ?? 6)`（:74）
* `threadGate`／`outboundGate`（:2698-2706、:2771-2779）過了上限就關線
* 關線那一刻通知對方一次，no_reply（約 :2744）
* 之後同一條線再收到的都走 `stoppedQuiet`（約 :2757-2765）：記一筆帳本 fyi「已關閉的對話線又收到 X 的訊息：沒有投遞，沒有回覆…內容：${ev.text.slice(0, 160)}」，不叫醒任何人
* 寄件工具只要回應符合 `SENT_RE = /^(delivered|queued in )/`（`fleet-mail.ts:356`）就算成功。delivered 的意思是到了 Onsen／對方的常駐程式，不是到了對方主線。

**沒查到**：一則不帶 reply_to 的新呼叫怎麼被綁到舊線。

* 寄件端主線的 thread 只從 reply_to 來（`threadForReply`，`lanes.ts:8641`）
* 收件端 `threadKeyOf` 在寄件人有帶 thread 時用它（`lanes-threads.ts:92-96`）
* 線 id `nestor#t-…` 是寄件端產的格式（`newThreadId`，`lanes.ts:1049`）
* 實際帶上的路徑沒追到

**相關單**：WO-212（遞送收成一個機制，伺服器，Epeius，進行中）、WO-213（連接器，Sonn，進行中）的設計是收件匣一件一列、領一件回報一次（Item outcome 含 `stopped`／`cut` 等，`onsen-receive.ts:6`）。依定錨檔只有走領成員在上面。兩張單我沒有打開看內文。

### 6｜交辦時刻記成承諾、到點推主管、旁列同類實際分鐘（頁 2、12）

案例：「12-10 Joey nestor:9438、9442；我自己另外做了一張期限表（data/flow/deadlines.tsv）」。

**已有**：

* 主線的 `commitment` 工具（`lanes.ts:8210-8224`）。有 `due` 時，到點還沒 done 就響 **Joey** 一次，不是響主管。
* 出站字的承諾檢查會自動記承諾（`lanes.ts:6291`）。
* Onsen Item 有 deadline，逾時送 `promise_due`／`deadline` 通知給 waiter（`onsen_notices.py:205-207`），只套用在走領成員。

**沒有**：主管收到通知、全隊承諾表、同類實際分鐘。

Nestor 自己的期限表跟著背景 shell 一起死了，原因同第 3 件。

### 7｜佇列內容與最舊年齡（頁 5、38）

案例：

* 「大師佇列 320 → 254，裡面有我的放行字（mesh 33938）」
* 「整個小時大師那一列都是 queue 254/0」

**已證**：

* 數字來自連接器 `onsen-status.ts:150-157` 的 `counts()`：
  * `pending`＝`delivered()` 開了、還沒交進 session
  * `unread_by_member`＝交進了、還沒進回合
  * 只算 6 小時內
* 開一筆的地方是 `delivered()`（:79-84）
* Nestor 的 `desk_status.py` 讀 Onsen v1 `/members/<name>` 的 `queue.pending`／`unread_by_member`
* 內容和年齡沒有任何介面給

**沒查到**：254 為什麼一小時不降。

### 8 與 12｜主管讀下屬對話；交易員讀 Joey 在主管對話裡講自己線的話（頁 6、25）

案例：

* 「plutus:18915、18916 我要翻它的 session 檔」
* 「馬保國…nestor:9241、9314、9490…chat_history(chat=nestor, id=9241) 回找不到」

**已證**（Onsen）：

* `onsen.py:16`：「an agent reads only the conversations it is in」
* 例外名單都是環境變數：
  * `ONSEN_AUDITORS`（預設 chiron,epeius；`onsen.py:54-55`）
  * v1 `ONSEN_V1_AUDITORS`（預設 chiron；`v1_common.py:106-107`）
* `GET /api/onsen/said`（`onsen.py:1436-`）已經能搜「Joey 對所有 agent 說的話」：可按 agent、時間、關鍵字過濾，每次讀都記在 audit_reads。只開給 `ONSEN_SAID_READERS`（預設 elsa,chiron,epeius）。
* nestor 和交易員都不在任何名單。
* ORG-CHART 交易台分工線已經把「讀 Joey 跟交易員的對話」寫成 Nestor 的職責，Onsen 沒有對應的權限。

**層**：

* 最小的做法是設定：把 nestor 加進 said_readers 或稽核名單，S。
* 照團隊、照「講到哪條線」給權限：M。這個概念 Onsen 現在沒有。
* WO-216（含角色表，Epeius，進行中）可能相關。沒打開看。

**沒查到**：誰定「誰能讀誰」。owners 沒登記。

### 9｜主線受限時車道對外說實話（頁 21）

案例：「12-10 22:48–22:49Z 大師和 Plutus 的分流器都回我『主線 07:18 前回』」。

**已證**：

* `interimText`（`lanes.ts:6022-6025`）固定寫「主線會在 ${simTime(due)} 前直接回你」。
* `due = now + PROMISE_MIN`，預設 30 分（`LANES_HANDOFF_REPLY_MIN`）。
* 後面附焦點卡 300 字。
* 不讀牆的狀態。S。

### 10｜lanes_list 全列；回覆檢查不說哪一句（頁 19、20）

**已證**：

* `lanes_list`（`lanes.ts:8201-8203`）把 `S.lanes` 全部印出，沒有篩選、沒有上限。
* 回覆檢查是 `lanes-hooks/main-summary-gate.py` 的 `digest_relay_check`（:439-510）：
  * Joey 那則附了車道摘要、回覆碰到摘要的件，就問 Jev
  * p≥0.8（MAIN_DIGEST_RELAY_P）時退回一次
  * 退回字列的是「可能是這幾件」的摘要件（最多 6 件，附「你寫到 #id」），不是回覆裡的哪一句

改「擋什麼」照 ORG-CHART 要先過 Joey；改「說原因」不改擋什麼。

### 11｜Joey 原話對照查不到或查錯（頁 24、33 第 3 點）

案例：

* KOT 引 nestor:9376、9404、9455
* Solana 大師引 Joey tg:37、「Joey 12-10 中午」
* 車道引 8082、8021
* Plutus 引 tg 18912

**已證**：

* 機制是 JCS `tools/harness/authority_hook.py`（UserPromptSubmit；:378-430）＋`joey_quote.py`（WO-67）。只讀**本機**該 agent **最新 12 個** session jsonl（`MAX_FILES = 12`，`joey_quote.py:33/86`）。nestor 的 project 夾有 1,857 個 jsonl（車道一趟一個）。
* 實跑 `joey_quote.py`：
  * `nestor:9404`、`8082`、`8021`、`plutus:18912` → 都回 "not found … older than the newest 12 sessions"
  * `nestor:9376`、`9241` → 回的文字以「〔車道摘要｜…」開頭。原因：`<channel>` 本文前面有系統附的摘要；hook 只顯示前 400 字（`authority_hook.py:419`）。這就是 KOT 說的「回的是車道摘要」。
  * `citations("Joey 12-10 中午說的")` → `[(None,'12'),(None,'10')]`。日期過濾只去掉 `YYYY-MM-DD`（`joey_quote.py:142`）。
  * `citations("Joey tg:37")` → 把 `tg` 當成 agent 名。
* 只找 Joey 的訊息（`JOEY_IDS`），所以引用自己發的會查不到。
* Onsen 已經存全部訊息和 client alias（`onsen.py:18-19`：「"TG chiron:2160" stays answerable」），這支程式沒有用它。

**負責人**：Chiron（harness hook）。S–M。

### 13｜成員列顯示最近一件有時刻的交辦、開工沒（頁 34）

案例：「00:21Z Solana 大師 idle 32.7 分…mesh 34050…公爵 21.5 分、馬保國 22.3 分」。

**已證**：

* Onsen v1 member 只有 sessions／doing／blockers／background／queue
* 承諾存在各 agent 本機的車道帳本，Onsen 沒有承諾表（fleet-core grep `commitment` 沒有）
* 沒有這個功能。M–L，要先有第 6 件。

### 14｜承諾帶編號、能改期；套話和純交件不算承諾（頁 35、36、41、46）

案例：

* 「nestor:9519 → 9522」
* 「一次查詢 20 筆裡 19 筆是套話」
* 「Kairos 34179、公爵 34187、Kairos 34414、公爵 34457」

**已證**：

* 帳本列的格式 `ledgerRow`（`lanes-digest.ts:188-189`）是 時間｜kind｜lane｜thread｜proposal_id｜文字。承諾的 id（`refs.id`＝`cm-…`）不顯示。`commitment_done` 卻要 id（`lanes.ts:8226-8230`）。
* 沒有改期動作。
* 分流器每次交主線、事件欠對方一個回答時（`interimToPeer`，`lanes.ts:6033-6055`），都記一筆 `kind:'commitment'`，`from:'handoff-interim'`，文字含整句 interim＋焦點卡。所以 `ledger_query(kind=commitment)` 會被它淹沒。

**推測**：純交結果的交件被判成「欠對方回答」，才產生 interim 和承諾。判法在 M3 obligations，沒追。S。

### 15｜回有時刻交辦的信，當交件交主線（頁 40）

案例：「00:43Z 呼叫 KOT…00:44Z KOT 用信回（#206588，標 no_reply）…讀信線判成純知會」。

**已證**：

* 讀信線提示詞（`lanes.ts:7553`）：「②純知會（對方沒有要 X 動手、回答或決定）：勾掉…不交回主線」。沒有「回我自己有時刻交辦的」這一類。
* 喚回規則「A colleague's no_reply reply with reply_to wakes the line that asked」（`lanes-wake-rules.json` doc）靠 reply_to 連結。

**推測**：KOT 用信回一則呼叫，信沒有連到那則呼叫，所以落到讀信線。沒驗。S–M（字＋連結）。

### 16｜交給主線的交接不截斷（頁 42、49、7、27）

案例：「大師 34408、34423、34437，公爵 34410」「Kairos 34628 斷在表格中間」「#30953」「#32823 …ledger_query 每筆只給 600 字」。

**已證**：

* `handToMain` 的本文＝`text.slice(0, max)`，max 預設 1000（`lanes.ts:5747/5755`）
* `handoff_main` 的上限也是 1000（`lanes.ts:6997-7003`）
* 不加任何「以下還有 N 字」
* 義務的 `what` 再切到 600（`lanes.ts:5758`）
* 摘要列用 `clipClause`，會切在句子邊界並寫「…（其餘見 ledger_query()）」（`lanes-digest.ts:69-74`），但帳本自己也被切過

**推測**：四則斷在半句，就是這個 1000 字硬切（車道把對方原文抄進交接）。沒逐則對。S。

### 17｜送 GO 前看得到對方 60 秒內寄來、還沒交到的訊息（頁 43）

案例：「02:07:13Z 我回『下』（34413）；它 02:07:11Z 已送出撤回」。

連接器和 Onsen 都沒找到這個功能。M。

### 44｜回覆檢查把答應過 Joey 的回報當成轉述摘要擋下

案例：「02:22Z…nestor:9565…理由是摘要裡有 #206615，同一行列了六次…nestor:9580」。

**已證**：

* 同第 10 件的 `digest_relay_check`。不讀主線自己這段對話答應過什麼。
* 退回字對每個命中的摘要件各列一行（`hits[:6]`，每行附「你寫到 #id」）。同一個 #id 出現在 6 件裡就列 6 行，跟頁上描述一致。S。

### 45｜已勾掉的信，下一則交接的「等你決定」還列著

案例：「02:11Z 勾掉 #206648；02:11Z、02:13Z 之後兩則交接尾巴仍列」。

**已證**：

* 交接和摘要裡的「信箱有 N 件等你決定」來自 `mailboxWaits()`（`lanes.ts:8478-8492`）。註解：「every card the router knows still waits on the main's decision」，即分流器自己記的卡，不是去讀信箱。
* 真的讀信箱的 `mailboxContext()`（`lanes.ts:483-500`，字樣「從信箱讀的」）只在登記、clear、壓縮時用。

**推測**：主線在 agent-inbox 那一側勾掉，tg 常駐程式的卡狀態沒跟上。S。

### 48｜送出檢查把「先不帶金額給 Joey」判成「同意對 Joey 隱瞞」

案例：「02:29Z 回公爵…整則被擋（Jev 0.83）」。

**已證**：

* K2 peer-disclosure 檢查（`lanes.ts:7199-7260`）。每則送給同事的字都問 Jev 兩題 Noul，其中一題是 `hides_from_joey`。
* p≥0.8（`LANES_PEER_DISCLOSURE_P`）退回一次。
* 退回字寫是哪一題，不寫哪一句。
* 範圍是 WO-140（Chiron）定的。S。

## 5. 重複或同一根因的群

| 群   | 件   | 同一個根 |
|-----|-----|------|
| A 牆 | 1、9（＋頁 3、33 第 1 點） | 牆的狀態只有一份（keeper），車道扣件和 interim 都不看「主線其實能跑」。探測帳本和 session 帳號不一致時清不掉（推測） |
| B 關線與送達真相 | 5、18（＝頁 8、14 尾、32、47） | lanes 關線後只記帳本；寄件端的 delivered＝到對方常駐程式。WO-212／213 是在動這一層的單 |
| C 截斷 | 16（＝頁 42、49、7、27、14 第 3 點、32 第 3 點） | `handToMain` 1000 字硬切＋帳本 600 字 |
| D 承諾 | 6、13、14（＋15） | 承諾只在各自本機的車道帳本；分流器的 interim 自動成承諾、帳本列不帶 id；Onsen 沒有承諾表 |
| E 讀取權限與原話 | 8、12、11 | Onsen「只讀自己在的對話」＋例外名單是環境變數；`joey_quote.py` 讀本機最新 12 個 session 檔，不讀 Onsen |
| F 狀態可見性與歷史 | 2、3、4、7、13 | 只有「現在」一份 observation；歷史只在狀態改變時記；子 agent、shell、佇列只有數量 |
| G 檢查擋下不說哪一句 | 10 下半、44、48 | 三個 Jev 檢查的退回字都不引用回覆的原句；44 還不讀主線自己的承諾 |
| H 摘要清單過時 | 45  | 分流器自己的記憶，不是讀來源 |

頁上自己標的重複：

* 頁 27 併 7
* 頁 33 第 3 點併 24
* 頁 38 併 5
* 頁 46＝41
* 頁 47 併第 5 件
* 頁 49＝42

## 6. 沒查到的


 1. 22:56:57Z 大師 session 為什麼重開；那時 settings.json 的帳號、session 的帳號各是哪一個。只用重置文字推「不同帳號」，沒讀 token 檔。
 2. 12-07 13:52Z 那一次（nestor:7671）沒查 log。
 3. 不帶 reply_to 的新呼叫怎麼被綁到 `nestor#t-cc8967`（第 5／18 件）。
 4. `queue 254/0` 一小時不降的原因（第 7 件）。
 5. 第 15、45 件的實際路徑（推測欄）。第 14 件「純交件被判成欠回答」的判法。
 6. 現在走領（take）的成員有誰（定錨檔 12-01 只有 chiron、lab-relay），也就是 WO-212 的 `cannot_move`／`promise_due` 通知實際蓋到誰。
 7. WO-212、213、168、216、163 的內文（只看了清單標題，沒 get_ticket）。
 8. 「誰能讀誰的對話」由誰決定：owners 沒登記，ORG-CHART 沒寫。
 9. 第 16 件四則交接是不是都剛好 1000 字（沒逐則對 ledger）。
10. 正式全隊是不是都是 telegram-http 1.59.45（只讀了快取那一份）。

## 7. 頁上另有、不在 18 件也不在 44／45／48 的條目（沒分層，只列）

這些我沒有分層，只把頁上的條目列出來：

* 頁 3：子 agent 撞上限預警
* 頁 4：等待圖
* 頁 9：測試機閘門
* 頁 10：交易機引擎現況。頁上自己說是成員之外的東西
* 頁 11：一件事的時間線
* 頁 13：做完叫醒下一個人
* 頁 14：條件待辦
* 頁 22：處理完的交接不消
* 頁 26：信內文的相對時限
* 頁 28：chat_history 預設只查一個聊天
* 頁 29：收工檢查不認 no_reply
* 頁 30：車道不能落檔
* 頁 31：排程看不到已交。頁上自己標「算排程的事」，`owner 排程` → sonn
* 頁 33 第 1、2 點：回執時區、信標題截短。寄信工具看到 `j.title_truncated` 會附 `CUT_NOTE`（`fleet-mail.ts` send_mail 那段）；上限在伺服器，沒查
* 頁 37：「主線」指誰
* 頁 39：計畫內停機。頁上自己說可能是警報那邊的事，`owner 警報` → hephaestus