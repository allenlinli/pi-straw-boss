---
title: 檢查塔台佇列
description: 先把舊事件隔離起來，保留原檔，也不交給塔台執行。
---

工作區佇列裡的未決事件過了 24 小時仍會保留。等待中的事件達 1,000 個，或連同擱置的事件共達 2,000 個，塔台就拒收新事件，不會丟掉最舊的。等佇列有空位，再重送被拒收的訊息。到期的追蹤提醒會自動重試。

## 選擇事件

請以本機擁有者的身分，在套件安裝目錄執行指令，使用和 sb server 相同的資料目錄與 Herdr socket。把 `wA` 換成工作區 ID。這個指令只讀取指定工作區的塔台，不處理主塔台。

```sh
node dist/server/cli.mjs queue --workspace wA --dry-run
```

`rows` 列出可隔離事件的 ID、序號、種類、時間、位元組數和 SHA-256，不顯示訊息內容或寄件者。`skipped` 是略過的件數，包括已擱置、執行中或已結清的事件。若有執行尚未結束，或無法確認事件歸屬，整批操作都可能遭到拒絕。

若只想隔離其中幾筆，請加上 `--ids ID,ID` 再預覽一次，隔離時用新的 `snapshot` 和同一組 `--ids`。省略 `--ids` 就會隔離預覽列出的所有事件。`snapshot` 為 `null` 表示沒有可移動的事件。

## 隔離與還原

先安排停止 sb server，等程序退出。停機會影響這台 server 上的所有工作區。關閉塔台或停用服務可能清掉身分紀錄，導致無法還原。佇列指令本身不會停止或啟動 server。

```sh
node dist/server/cli.mjs queue --workspace wA --quarantine SNAPSHOT
```

把 `SNAPSHOT` 換成預覽傳回的完整值。若選取的事件有變動，請重新預覽。後來收到的事件留在原佇列。原檔移到 server 所在 slot 的 `tower/wA/quarantine/SNAPSHOT/`，還原後也保留。重啟 server 不會重送這些事件。

要把整批事件放回擱置清單，請確認 server 已停止，塔台身分也沒變，再執行：

```sh
node dist/server/cli.mjs queue --workspace wA --restore SNAPSHOT
```

佇列要容得下整批事件才能還原。每批只能還原一次，還原後的副本留在擱置清單，按 **Deliver again** 才會回到等待佇列。

若隔離或還原中斷，請用 `--dry-run` 查看 `pending` 和 `snapshot`，再用同一份快照重做中斷的操作。完成前，塔台不會接手這批事件。若驗證失敗，請保留檔案以供檢查。
