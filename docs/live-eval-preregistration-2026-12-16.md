# 实盘评估预注册（Pre-registration）— 2026-12-16

> 本文件在评估数据产生**之前**写定。评估期内不得修改本文件中的参数、指标与决策规则；
> 任何偏离必须以追加（append-only）的“偏离记录”形式写在文末，并注明原因。

## 1. 被评估对象（冻结）
| 项 | 值 |
|---|---|
| 实盘代码 | `dd90eb3`（含 `1a5a2c1` 模式安全/零滑点开仓修复、`7183e6f` 及之前） |
| 策略参数 | `DEFAULT_POLICY_CONFIG` @ `dd90eb3`：`minFeeToBinStepRatio=1.0`，`minBidBins=8`，`minHarvestFeeSol=0.0003`，`minHarvestFeeBps=10`，其余不变 |
| 风控 | runtime-config：总部署 5 SOL、单仓 1 SOL、最多 4 仓、日回撤 3%；冷却：池 6h/18h、全局 2 池/90m → 3h |
| 评估起点 | 2026-12-16 05:45:38 UTC（`dd90eb3` 部署重启时刻） |

## 2. 假设
- **H1（整体）**：新参数下实盘已实现收益 ≥ 0（SOL 计价，扣除 gas/swap，按资金·天归一）。
- **H2（剔除 WBTC，f/s 门槛）**：在影子对照中，`f/s<1` 池（当前即 WBTC/SOL）的纸面收益 ≤ 0。
- **H3（收割门槛 10bps）**：处理组与对照组的纸面收益差不显著（|差| 的 95% CI 包含 0），且处理组往返次数更少。
- **H4（纸面模拟可信度）**：影子处理组（与实盘同参数）的纸面收益与实盘收益方向一致，量级差 < 2×。

## 3. 数据来源
1. 实盘账本 `data/live-executor/realized-ledger.jsonl`（`ts >= 评估起点`，`dryRun=false`）。
2. 影子 A/B（`dlmm-shadow-ab.service`，只读链上数据、零交易）：
   - `CONTROL_PRE_DD90EB3`：`minFeeToBinStepRatio=0, minHarvestFeeBps=0, minBidBins=4`（旧参数）
   - `TREATMENT_DD90EB3`：与实盘相同的默认参数
   - 两组使用**同一份**行情快照、同一套冷却/风控/成本假设；纸面手续费按链上 bin `fee_amount_*_per_token_stored` 增长 × 虚拟份额（含稀释）计算。

## 4. 指标（预先定义）
- 主指标：**已实现 PnL / 资金·天（%/d）**，资金·天 = Σ(持仓时长 × allocatedSol)/1 天。
- 次指标：每笔 PnL（bps）均值 ± 标准误；收割/止损笔数比；下破单均亏损；`inRangeSec/inRangeTrackedSec`；`feeXSol+feeYSol`；`swapCostSol`。
- 统计：每笔 PnL 的均值与 95% CI（t 分布）；组间差用按日配对差的均值与 95% CI。

## 5. 决策规则（评估点与阈值预先锁定）
| 检查点 | 条件 | 动作 |
|---|---|---|
| **D7**：≥ 7 天 **且** 实盘 ≥ 110 笔 | 实盘主指标 ≥ 0 且 H4 成立 | 进入下一阶段（markout 采集 / edge 准入），参数可按“滚动前推”重新估计 |
| D7 | 实盘主指标 ≈ 0（95% CI 跨 0） | 延长至 D14，不改参数 |
| 任何时点：实盘 ≥ 200 笔 | 实盘每笔 PnL 95% CI 上界 < 0 | **停实盘**（SET_MODE PAUSED 后 EMERGENCY_FLATTEN），仅保留影子 |
| D7 | H2 不成立（WBTC 在对照组显著为正，CI 下界 > 0） | 撤销 f/s 门槛或下调至使 WBTC 通过 |
| D7 | H3 不成立（处理组显著更差） | 收割门槛回退到 0.0003 SOL |
| 任何时点 | 日回撤熔断 / 连续 tx 失败熔断触发 | 按既有风控处理，不视为参数调整 |

## 6. 禁止事项（评估期内）
- 不修改策略参数、准入规则、冷却参数、仓位大小。
- 不根据中间结果“微调”；中间结果只用于监控故障，不用于决策。
- bug 修复允许，但须记录于偏离记录，并说明是否影响策略行为。

## 7. 偏离记录（append-only）
| 日期 | 内容 | 是否影响策略行为 |
|---|---|---|
| 2026-12-16 | 新增影子 A/B（`shadow-ab.mjs` + `dlmm-shadow-ab.service`）；`createDefaultMeteoraCandidateFetcher` 增加可选 `screenConfig` 参数（默认 `{}`，实盘不传） | 否（实盘行为不变；影子只读、零交易） |
| 2026-12-16 | 报告：`node research/live/executor/shadow-ab-report.mjs`（实盘 + 两组影子，自评估起点起） | 否 |
| 2026-12-16 | 线上 Review 缺陷修复：修复 `SET_MODE DRY_RUN` 实盘无人托管告警死代码、改为有符号 `swapCostSol` 消除退出期反弹截断偏差、清理 `entry-meta.json` 过期已关仓条目（保留 `knownPoolByMint`）、`shadow-ab.mjs` RPC 后取时戳与透传 `positionRanges`、`shadow-ab-report.mjs` 补齐 `null` 过滤 / 精确小样本 `t` 临界值 / 按日配对差 95% CI | 否（纯运维安全、账本归因与报告统计修复，不改变任何策略参数或交易决策） |
| 2026-12-16 | 新增独立只读实验通道 `SHADOW_EXP_ARMS` / `shadow-exp.mjs` / `dlmm-shadow-exp.service`（`data/shadow-exp/`）及 `shadow-ab-report.mjs` 资金利用率（`utilizationPct`）与日均笔数（`tripsPerDay`）统计；所有新特性均置于可选参数开关之后 | 否（不修改 `DEFAULT_POLICY_CONFIG`、`SHADOW_ARMS` 及冻结实盘 `dd90eb3` 默认行为；实验影子完全只读且与实盘隔离） |
| 2026-12-16 | 12:31:37 UTC 实盘执行器 `dlmm-live-executor` 经人工触发 `OPERATOR_EMERGENCY_FLATTEN`（清仓 2 仓转回原生 SOL，NAV `4.961900 SOL`）并切换至 `PAUSED`（`dryRun=true, liveTradingArmed=false`），实盘样本停留在 4 笔；`shadow-ab` 与 `shadow-exp` 保持只读运行不变 | 是（实盘样本暂停累积，D7「实盘 ≥ 110 笔」门控在恢复前无法达成；影子对照组不受影响） |
| 2026-12-17 | 21:43（+07:00）全量拉取 VPS 日志快照至 `data/vps-logs/2026-12-17_2143/` 做中期监控审计，发现 `WATERFILL_SHAPE` 存在区间塌缩实现缺陷、`HIGH_UTIL_POSITIVE_EV` 存在参数尺度失配；按预注册纪律**不修改代码、不重启服务**，将全部缺陷与归因口径追加登记至下文第 8 节，留待最终评测统一纳入考量 | 否（纯记录，不改动任何运行中服务或参数） |
| 2026-12-17 | 按用户指令在本地代码库修复上述 3 项已知问题：① `computeWaterfillWeights` 增加 25% 均匀底仓混合并保持 `maxBinSharePct` 上限，且 `shadow-ab.mjs` `openPosition` 保留规划边界 `plan.lowerBinId..plan.upperBinId`；② `HIGH_UTIL_POSITIVE_EV` 校准 `baseEvDailyPct=1.5 / maxEvDailyPct=5.5 / maxBinCrowdingPct=22` 及 `maxUpwardDriftPct=0.008 / maxUpwardDriftBins=7 / upwardDriftMinBinsRatio=0.35`；③ `live-daemon.mjs` 在 `PAUSED` 且空仓无残余资产且未武装时将 `reconcileWallet` 节流至 60s（任何持仓/残余/武装/控制指令立即恢复 10s）。全量单测 60/60 通过；已于 **`2026-12-17T14:57:49Z`** 推送至 VPS 并重启 `dlmm-shadow-exp.service` 与 `dlmm-live-executor.service`（保留全部旧账本与在途仓，终评需按 `2026-12-17T14:57:49Z` 切分 `WATERFILL_SHAPE` 与 `HIGH_UTIL_POSITIVE_EV` 的修复前/修复后表现） | 仅影响 `WATERFILL_SHAPE`、`HIGH_UTIL_POSITIVE_EV` 与 `PAUSED` 待机 RPC；**不影响**冻结的 `dd90eb3` 默认策略、`SHADOW_ARMS`（Control/Treatment）、`CALIBRATED_GATE`、`ASYMMETRIC_EXIT`、`FAST_EXIT_2S_PROXY` |

## 8. 中期监控发现与最终评测必纳考量（append-only）

### 2026-12-17 14:43 UTC（25.6h `shadow-exp` / 32.6h `shadow-ab` 快照：`data/vps-logs/2026-12-17_2143/`）

> 本节仅记录中期故障审计中确认的实现缺陷、参数尺度错配与统计偏差风险；**评估期内严禁据此热修或重开实验**，最终评测出结论时必须逐项纳入归因。

1. **`WATERFILL_SHAPE` 存在确认的实现 Bug（`WATERFILL_BOUNDS_COLLAPSE`），终评不可将其原始 PnL 直接解读为“水填充形态理论失效”**
   - **现象**：账本平均区间宽度仅 `5.6 bins`（对照组 `CALIBRATED_GATE` 为 `15.8 bins`），在 `CLAUDIA/SOL` 甚至塌缩至 `[-336..-334]`、`[-352..-350]`（仅 3 bins），在 `STONK/SOL` 塌缩至 4~5 bins；`inRangeShare` 跌至 `24.1%`，产生 9 次止损、高额 `swapCostSol`（`0.03386 SOL`）并触发 `GLOBAL_BREAKDOWN_PAUSE`。
   - **代码根因**：`positive-ev-policy.mjs` 的 `computeWaterfillWeights` 将底部 22% 缓冲（`bottomWeight: 0`）及外部深度高于水位的 bin 权重置为 `0`；`quoteLpDeposit` 跳过零权重 bin 后返回收缩区间 `q.lowerBinId..q.upperBinId`；`shadow-ab.mjs` 直接用 `q.lowerBinId / q.upperBinId` 覆盖仓位边界，导致原本「底部留空缓冲抗跌」反变成「止损下界大幅上移 + 1 SOL 全部挤进顶部 3~5 个浅 bin」。
   - **终评处理**：将该臂标为 `INVALID_IMPL_BUG`，不作为形态假设的否定证据；下一轮修复（保留规划 `plan.lowerBinId` 作为仓位边界 + 给 `midIds` 设最小正权重底线）后重新评估。

2. **`HIGH_UTIL_POSITIVE_EV` 存在参数尺度错配，终评需区分「高利用率方向」与「本轮参数尺度错误」**
   - **失配 A（动态仓位反被压小）**：`computeDynamicPositionSizeSol` 沿用 `baseEvDailyPct=2.0% → maxEvDailyPct=12.0%` 线性映射 `[0.5, 2.0] SOL`，但经过 `feeCaptureCalibration=0.4` 校准后准入池子实际均 EV 仅约 `3.1%/d`（映射系数 `t ≈ 0.11` → 目标约 `0.66 SOL`），叠加 `maxBinCrowdingPct=18%` 后优质深池（如 `ZEC/SOL`）被锁死在底线 `0.500 SOL`，均笔仓位仅 `0.712 SOL`（反低于固定 1.0 SOL 基线）。
   - **失配 B（0.4% 过紧上漂回收切碎持仓）**：`maxUpwardDriftPct=0.004` + `maxUpwardDriftBins=4` + `upwardDriftMinBinsRatio=0` 造成 `28/39`（72%）笔交易为 `UPWARD_DRIFT_PURE_SOL_RECLAIM` 空跑（16 笔零手续费），中位持仓被腰斩至 `20.3m`（`CALIBRATED_GATE` 为 `44.8m`），平仓后又被 `VR4_NON_CONSOLIDATING` 拦截，导致资金利用率反降至 `14.3%`（低于 `CALIBRATED_GATE` 的 `22.8%`）。
   - **失配 C（高位重开放大软底止损）**：高频回收重开导致其在 `12-16 21:40` 高位重开 `CLAUDIA/SOL` `[-350..-339]` 并于 `12-17 00:21` 触发 `SOFT_BOTTOM_EARLY_EXIT` 单笔亏损 `-0.02507 SOL`（`-258.9 bps`）。
   - **终评处理**：不据此否定动态仓位或高利用率方向；下一轮需先将 `maxEvDailyPct` 对齐校准后 EV 分布（如 `5%~6%` 或 `minSolPerPosition=1.0`）并放宽 `maxUpwardDriftPct` 后重测。

3. **终评跨组对比的强制口径检查清单**
   - **同时间窗口对齐**：`shadow-ab` 启动于 `2026-12-16T06:04:10Z`，`shadow-exp` 启动于 `2026-12-16T13:07:41Z`；跨通道比较（如 `TREATMENT_DD90EB3` vs `CALIBRATED_GATE`）必须按 `ts >= 2026-12-16T13:07:41Z` 对齐，剔除前 7 小时的行情差异。
   - **已实现 PnL 与含在途仓 MTM 总 NAV 双口径并列**：因 `minHarvestFeeBps: 25` 会推迟落袋时点（例如 12-17 快照中 `CALIBRATED_GATE` vs `ASYMMETRIC_EXIT` 已实现差 `+0.01174 SOL`，但含在途仓未领费 MTM 后总 NAV 仅差 `+0.00665 SOL`），终评必须同时给出已实现口径与期末全平/MTM 口径。
   - **`SOFT_BOTTOM_EARLY_EXIT` 单独反事实归因**：重点对比 `CALIBRATED_GATE`（无软底止损）与 `ASYMMETRIC_EXIT`（有软底止损），不仅核算单笔减损/误杀，还必须核算其连带触发 `GLOBAL_BREAKDOWN_PAUSE`（3h 全局休眠）造成的机会成本。
   - **实盘样本缺失处理**：实盘停在 4 笔（已 `PAUSED`），终评需明确区分「可由影子验证的策略边际（H2/H3/实验臂对比）」与「仍缺实盘样本验证的模拟保真度（H1/H4）」。
   - **运维附带项**：`dlmm-live-executor` 在 `PAUSED` 状态下仍每日消耗约 `383k` Helius RPC credits（日预算 ~23%，主要来自 `getProgramAccounts` / `getMultipleAccounts`），终评结束后一并优化以降低待机配额消耗。
