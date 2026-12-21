---
title: Orca 的 SB Net 外掛
description: 在 Orca 查看本機 pi 工作階段及其子代理，並切換到對應的終端窗格。
---

SB Net 會列出 Git 工作樹與一般資料夾工作區中的本機 pi 工作階段。子代理列在派出它的工作階段下方。點選一列就能切換到對應的終端窗格，即使兩個子代理同名也不會切錯。

下圖兩個同名的 `hold` 子代理分別在 `GitTest` 和 `FolderTest`。點選哪一列，就切到哪個子代理的終端窗格。底色只表示滑鼠停在哪一列，不代表目前焦點在哪個窗格。

<img src="/pi-straw-boss/docs/img/orca-sb-net.png" width="350" alt="Orca 的 SB Net 面板中，GitTest 和 FolderTest 各有一個正在工作的 hold 子代理" />

## 安裝並開啟

此面板已在 macOS 上用 Orca 1.4.316、pi 1.10.0 和 SB Net 0.1.0 驗證。請啟用 Orca 的 pi 整合，讓面板能顯示代理狀態，並使用 pi 的預設代理目錄（`~/.pi/agent`）。

1. 將 pi 套件釘在指定版本，接著在 pi 執行 `/reload`。npm 套件內附 `orca-plugin/`，但安裝 pi 套件不會替你在 Orca 安裝或授權外掛。

   ```bash
   pi install npm:pi-straw-boss@0.183.0
   ```

2. 在 Orca 的本機終端，以絕對路徑安裝外掛。下列路徑適用於使用 pi 預設代理目錄、為目前使用者安裝 npm 套件的情況：

   ```bash
   orca plugin install "$HOME/.pi/agent/npm/node_modules/pi-straw-boss/orca-plugin"
   ```

   SB Net 以受信任的 Node 程序執行。在 Orca 核准之前，請確認來源並查閱要求的權限：`workspace:read` 用來查找工作區和終端窗格，`workspace:write` 只用來切換到指定的終端窗格，`agent:read` 用來讀取代理狀態。釘版不等於 Orca 授權。

3. 開啟面板，從本機 pi 工作階段派出一個子代理，以確認面板能讀到派工：

   ```bash
   orca plugin open local.sb-net --panel net
   ```

   子代理會列在派出它的工作階段下方。點選子代理可切換到它的終端窗格；從原工作階段取消派工後，該列會消失。若沒有看到某個工作階段，請確認它在本機執行、使用預設代理目錄，並已載入釘版套件。

面板讀取本機的派工紀錄，超過 30 秒未更新的紀錄會失效。面板無法可靠標示目前焦點所在的終端窗格，也不提供 Herdr 通訊網、塔台或 GUI 核准功能。
