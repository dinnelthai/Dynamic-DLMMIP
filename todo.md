# Dynamic-DLMMIP 修复清单（零过拟合 · 机理优先）

> 依据 `data/vps-logs/`（15.03h `v2.5-sol` 线上日志）审计结论按顺序逐项修复。
> 严守防过拟合红线：不调整止损百分比、`widthScale`、`rebalanceOutMs`、移仓冲击倍数，不拉黑个币，保持 `conservative` 与 `balanced` 对照组冻结（`controlGroupFrozen: true`）。

---

## 任务进度

- [x] **Task 1 (P0 工程修复)：根治 8h V8 OOM 内存泄漏与 30% CPU 空耗**
  - 已完成：`cockpit-server.mjs` 解除批拉取对手动单池 `sessions` 的冗余驱动并给全部内存缓存加 LRU 上限；`research/engine/session.mjs` 支持 `streaming: true` 滑动窗口裁剪与轻量化 `decisions`；`decision.mjs` 透出 `flags` 修复 `SLOW_BLEED_STRESS` 断连；`auto-hunter.mjs` 切换 `manual`+`streaming` 模式并限制 `priceTrails`/`impactHistory` 容量。
  - 验证：新增 `Audit Task 1` 单测，全量 `cockpit.test.mjs` (17/17) + `research/test.mjs` 通过。

- [x] **Task 2 (P0 工程修复)：消除候选池 `65s` 轮询缓存与 `15s` 开仓新鲜度死锁**
  - 已完成：`auto-hunter.mjs` 将非活跃候选池轮询 `maxAgeMs` 由 `65s` 调为 `25s`，并在每轮有空槽策略时对 Top 3 合格但快照过旧（`>15s`）的高分候选池按需补拉实时链上快照（`maxAgeMs: 14000`），避免高分池 77% 时间被跳过。
  - 验证：新增 `Audit Task 2` 单测，全量 `cockpit.test.mjs` (18/18) + `research/test.mjs` 通过。

- [x] **Task 3 (P0 容量算法修复)：单格份额 `> 25%` 改为单格容量削峰重分配，取代整单流产**
  - 已完成：`simulator-core.mjs` 的 `quoteLpDeposit` 支持 `maxBinSharePct` 容量削峰（留 2% 舍入安全余量，按 `extVal * s / (1 - s)` 限制超限单格，仅向有外部流动性的邻格重分配富余资金，全区间饱和则顺势缩容返还现金）；`auto-hunter.mjs` 开仓传入 `maxBinSharePct: MAX_BIN_SHARE_PCT` 并要求削峰后 `deployedValueQuote >= 0.15`。
  - 验证：新增 `Audit Task 3` 单测，全量 `cockpit.test.mjs` (19/19) + `research/test.mjs` 通过。

- [x] **Task 4 (P1 猎池与准入重构)：打通“最新狗”全网短周期发现 + 因果流动性准入 + 槽位/僵尸仓解锁**
  - 已完成：
    - `scanGlobalPools` 修复 Meteora DatAPI 失效参数（`sort_key` → 实测验证有效的 `sort_by=fee_24h:desc`、`volume_24h:desc`、`fee_30m:desc`、`fee_tvl_ratio_30m:desc` + `filter_by=tvl>=5000`），并修复 `masterScored` 在 `balanced` 拒单时误覆盖合格策略字段的问题；
    - `scorePoolCandidate` 保持 `conservative`、`balanced` 冻结对照组与 `alpha_portfolio` 零改动；为 `aggressive` 与 `sol_sniper` 打通 30m 短周期新池流量回退、用链上真实退出深度/毒流门禁 + 基础分散持币门槛（`300/400` 持币、`$50K` 市值底线）取代滞后的 `$1M` 市值硬杀，并修复 `sol_sniper` 在实时日化仍 `>=1.5%/日` 时因 `pulseAccel<0.38` 误杀（实测 `LIANG-SOL`、`RUMORS-SOL` 均正常入围）；
    - 经风险机理审视，保留 `sol_sniper` 3 槽位上限以严控高相关性 Meme 尾部敞口，通过新增 **100% 纯 SOL 零滑点僵尸/失格仓换马机制**（持仓 >=45m 收息 <0.025%/h 或 >=20m 评分跌破 46 且有 >=60 分候选等待时零滑点腾槽）根治槽位锁死。
  - 验证：新增 `Audit Task 4` 单测，全量 `cockpit.test.mjs` (20/20) + `research/test.mjs` 通过。

- [x] **Task 5 (P1 第一性原理算法修正)：单边接针几何配重修正 + 移仓经济门禁首达驻留时间模型**
  - 已完成：
    - **单边接针几何配重**：在默认停用 `AskRecovery`（`enableAskRecovery === false`）模式下，`sol_sniper` 与 `alpha_portfolio` 纯 SOL 脉冲袖的买墙配重改为均匀 `spot`（消除最底格 `lowerBinId` 40% 零缓冲重仓直撞止损的结构性 0.19x 负盈亏比；显式开启 `enableAskRecovery: true` 时保留 `bid_ask` 消融兼容）；
    - **移仓经济门禁物理驻留时间**：`autonomousRebalanceBot` 以区间半宽 $W$ 与实测 5m 波动率 $\sigma_{5\text{m}}$ 推导布朗首达驻留时间 $\mathbb{E}[\tau] = \mathrm{clip}((W/\sigma_{5\text{m}})^2 \cdot (5/60)\text{h},\; 0.25\text{h},\; 4\text{h})$，且在 `rebalanceCount >= 1` 时融合当前仓实测驻留时长，替代硬编码 `4h` 幻想窗口，并记录 `expHorizonHours`。
  - 验证：新增 `Audit Task 5` 单测，全量 `cockpit.test.mjs` (21/21) + `research/test.mjs` + `research/*.test.mjs` 全部通过。

- [x] **Task 6 (P0 止损预算可行性门禁 + 拒绝日志降噪，基于 6.25h 实盘复盘)**
  - 已完成：
    - `auto-hunter.mjs` 在 `scorePoolCandidate` 与 `autonomousOpenBot` 建立基于策略自身止损预算的总执行成本可行性门禁（`conservative`/`balanced` 冻结对照组保持零改动）：单边纯 SOL 校验 `exitTotalCostBps <= |stopLossPct| * 100 * 0.45`，双边非冻结策略按精确来回换汇系数校验 `1.5 * totalFeeBps + 0.5 * entryImpact <= |stopLossPct| * 100 * 0.50`（自动拦截 5% 高税自爆池，放行 1.0%～1.5% 正常高费新狗）；
    - 新增 60s 有界节流器 `logThrottledReject`，消除 `POOL_EXIT_IMPACT_REJECTED` / `POOL_IMPACT_REJECTED` / `POOL_FEE_EXCEEDS_STOP_BUDGET` 高频刷屏。
  - 验证：新增 `Audit Task 6` 单测，全量 `65/65` 单测（含 `cockpit.test.mjs` 22/22）+ `research/test.mjs` 全部通过。
