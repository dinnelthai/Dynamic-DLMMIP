# Antigravity 开发与部署任务单（降本增效 · 最终拍板版）

> **决策状态**：已与业务方讨论确认，仅执行**零过拟合风险、高确定性降本**的 3 项改动；其余易过拟合参数与策略假设明确冻结不动。
> **目标代码路径**：`research/live/cockpit/` + VPS (`/opt/autoresearch-dlmm`)

---

## 必须执行的 3 项任务

### Task 1：修复换仓经济门禁死锁漏洞，并在实盘默认开启 `enableEconomicRebalanceGate`
- **背景与代码位置**：
  - `research/live/cockpit/auto-hunter.mjs:223` 当前默认 `enableEconomicRebalanceGate = false`，且 `research/live/cockpit/cockpit-server.mjs:104` 初始化引擎时未开启，导致第 511 行的成本收益门禁与第 665 行的“连续 0 成交空移拦截（`emptyChaseBlocked`）”在实盘全部未生效。
  - 同时 `auto-hunter.mjs:511-518` 存在死锁漏洞：门禁拦截后仅 `return false`，既未退避也未撤池，导致出界仓位每 4 秒重复空算 `quoteLpDeposit` 且永久占用槽位。
- **开发要求**：
  1. **修复拦截死锁与退避逻辑**（`auto-hunter.mjs`）：
     - 在 `markBotToMarket` 中，当 `nowInRange === true` 时重置 `bot.economicHoldCount = 0`。
     - 在 `autonomousRebalanceBot` 第 511-518 行门禁触发（`expGain4hSol < rebCostSol * 1.5`）时：
       - 递增 `bot.economicHoldCount = (bot.economicHoldCount || 0) + 1` 并更新 `bot.lastRebalanceAt = Date.now()`（按 `effRebMs` 退避，避免 4 秒高频空转）。
       - 若连续被经济门禁拦截达到退出条件（例如 `bot.economicHoldCount >= 2` 或 `outDurationMs >= effRebMs * 3`），说明该池在当前价位已不具备正期望移仓价值，主动调用 `autonomousCloseBot(..., false)` 回收资金、加入 `exitedThisTick` 并施加 `exitCooldownMs` 冷却，释放槽位轮动至更高留存率池。
  2. **开启实盘开关**（`cockpit-server.mjs:104`）：
     - 将 `enableEconomicRebalanceGate: process.env.ENABLE_ECONOMIC_REBALANCE_GATE !== '0'`（默认 `true`）传入 `createAutoHunterEngine`。
     - **保持对照组冻结**：`conservative` 与 `balanced` 的 `controlGroupFrozen: true` 保持不变，天然与 `alpha_portfolio` / `aggressive` / `sol_sniper` 形成线上 A/B 对照。
- **验收标准**：
  - 在 `research/live/cockpit/cockpit.test.mjs` 新增单元测试，验证：
    1. 门禁首次拦截后更新 `lastRebalanceAt` 退避，不触发高频重复拦截；
    2. 连续拦截超限后自动撤池回收现金并进入冷却，不再死锁槽位；
    3. `controlGroupFrozen: true` 的策略不受经济门禁影响。

---

### Task 2：下线 `AUTO_ASK_RECOVERY`（按 Stage 3 消融结论采纳 B 组：跌穿买墙直接撤池）
- **决策依据**：Stage 3 6 池多行情 Frozen Test 中，**B 组（关闭 Ask 反抽、直接撤池）**在收益（`-3.381%` vs `-4.516%`）、最大回撤与硬止损次数（`0` vs `5`）上全面优于 A 组与 C 组（5m 趋势指标存在滞后，条件开启仍易接飞刀），与真实主网 19.1h 表现一致。
- **开发要求**：
  1. 在 `createAutoHunterEngine` 增加可配置开关 `enableAskRecovery = false`（实盘默认关闭，便于后续引入亚秒级毒流微结构指标后再做消融）。
  2. 在 `research/live/cockpit/auto-hunter.mjs:674-685`，当 `flipAsk` 触发（跌穿买墙满 180s）且 `!enableAskRecovery` 时：**直接调用** `autonomousCloseBot(spec, vault, bot, market, '跌穿纯SOL接针底线满 180s，按消融结论直接撤池止损（已停用Ask反抽）', false)`，并将 `${spec.id}:${pool}` 加入 `exitedThisTick`、施加 `exitCooldownMs` 冷却。
- **验收标准**：
  - 更新 `research/live/cockpit/cockpit.test.mjs`：
    1. 默认 `enableAskRecovery = false` 时，跌穿买墙满 180s 直接平仓结算 + 冷却，不触发 `AUTO_ASK_RECOVERY`；
    2. 显式传入 `enableAskRecovery: true` 时保留原回归用例通过。

---

### Task 3：验证部署并清空 VPS 旧日志，从干净基线重新点火
- **运维要求**（`bigint-buffer` V8 原生补丁与 3 通道并发已完成，无需重复）：
  1. 本地跑通全量测试：`node --test research/live/cockpit/cockpit.test.mjs` 与 `node research/test.mjs`。
  2. **停服清空旧版日志与状态（确保新周期 100% 纯净）**：在 VPS `/opt/autoresearch-dlmm` 停止 `autoresearch-cockpit.service`，删除 `data/autopilot/` 下所有旧文件（`events.jsonl`、`trades.jsonl`、`checkpoint.json` 等）。
  3. 部署 Task 1 + Task 2 改动并启动 `autoresearch-cockpit.service`，确认启动日志显示全新点火（5 个策略全部从干净的 20 SOL 起跑，且 `conservative`/`balanced` 保持冻结对照），记录部署 `gitSha` 与启动 UTC 时间。

---

## 明确禁止改动项（防过拟合红线）

以下事项**本次严禁改动**，避免针对 19.1h 短样本过拟合：
1. **禁止**调整 `autonomousRebalanceBot` 的移仓冲击上限系数（`spec.maxEntryImpactBps * 1.35`）。
2. **禁止**在开仓 `POOL_NEGATIVE_EV_SWAP_DRAG` 中硬编码波动率/IL 折扣公式。
3. **禁止**修改任何策略的止损百分比、bin 宽度缩放（`widthScale`）、移仓等待秒数（`rebalanceOutMs`），或将个币加入硬编码黑名单。
4. **禁止**改动 USDC / SOL 计价方向或引入对冲逻辑。
5. **禁止**修改 `conservative` 与 `balanced` 的 `controlGroupFrozen: true` 状态。

---

## 完成后请回传

1. `git diff --stat` 与修改后的关键代码片段；
2. 本地全量单元测试输出；
3. VPS `systemctl status`、部署 `gitSha` 以及重启后前 30 行 `journalctl` 日志（确认 `bigint` 告警消除）。
