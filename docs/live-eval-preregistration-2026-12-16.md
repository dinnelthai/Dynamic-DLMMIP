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
