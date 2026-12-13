# Dynamic-DLMMIP 实盘工程落地任务拆解单（纯 SOL 正 EV · 零合约对冲）

> **战略定型状态**：数学证明（Feynman-Kac 停时边值方程）、5.00 天主网 `BinArray` 校准样本外回测（`+17.59%`，`MaxDD 1.64%`）与 `a100_research` 128-Bit Q64 账本盲测均已验证通过。
> **当前目标**：将现有影子竞技场（`research/live/cockpit/`）收敛剥离为**单一、极简、真金白银链上闭环的实盘执行系统**（`research/live/executor/`）。

---

## 0. 全局不可妥协红线（所有新窗口开发必须 100% 遵守）

1. **绝对零合约对冲**：严禁引入任何期货、永续合约、期权或跨所对冲；全程 `100%` 纯 Solana 链上 Meteora DLMM `*/SOL`（`mintY === WSOL`）现货做市 + 纯 `SOL` 现金空仓（`NO_LP`）。
2. **锁定正 EV 选题范围（严禁加戏）**：
   - **准入标的仅限 2 类**：
     1. **活跃格筹码稀疏的成熟老盘 `MEME_VETERAN`**（如 `STONK/SOL`、`PUMP/SOL`、`ORE/SOL`、`CARDS/SOL`：`TVL >= $75K`、`MC >= $5M` 或 `TVL >= $300K`、`holders >= 5000`、`15 <= binStep <= 80`）；
     2. **与 SOL 强协整的主流盘 `COINTEGRATED_MAJOR`**（如 `WBTC/SOL`、`ZEC/SOL`、`JLP/SOL`、`JITOSOL/SOL`：必须通过官方 Canonical Mint 白名单或 `TVL >= $150K && MC >= $100M && holders >= 2000` 防仿盘校验，`4 <= binStep <= 80`）。
   - **彻底剔除**：一切稳定币池（`USDC/USDT` 等）及 `MEME_FRESH` 新土狗瀑布盘。
   - **行情仅限真盘整**：因果 4 步方差比 `VR(4) <= 0.80` + 路径效率 `<= 0.35` + 30s 毒流门禁 + Feynman-Kac 日化净期望 `EV_net(W*) > 0`；不满足时 `100%` 持纯 SOL 空仓（`NO_LP`）。
   - **执行仅限单笔原子纯 SOL 买墙**：`100%` 纯 SOL 单边挂现价紧下方窄区间被动买单（`[activeId - W_bins, activeId - 1]`，硬限制 **`4 <= binCount <= 24` 格**，确保单笔 V0 交易 `<= 1232 bytes` 原子上链，**进场 `0` 换汇滑点**）。
   - **彻底砍掉负 EV 动作**：禁止双边先买币开仓、禁止持币仓 `45m` 换马折腾、禁止破位后转挂 `Ask-Recovery` 死扛。
3. **私钥与资金安全红线**：
   - 私钥只允许从环境变量或权限 `0600` 的外部密钥文件加载，严禁入日志、严禁打印、严禁入 Git；
   - 默认运行在 `DRY_RUN=true`（构建真实报文并调用主网 `simulateTransaction` 验真，绝不签名广播）；仅当显式配置 `LIVE_TRADING_ARMED=true` 且资金不超硬上限时才允许广播。

---

## 1. 可直接复用的现有代码资产

- **正 EV 数学与链上深度算法**：`research/live/cockpit/auto-hunter.mjs`（`v4.0-positive-ev` 中的 `classifyAssetTier`、`COINTEGRATED_MAJOR_MINTS`、`measureRangeExternalLiquiditySol`、`solveKilledOuStoppingBvp`、`computeExpectedNetEvDaily`、`optimizeFeynmanKacWidth`）
- **链上批量解码器**：`research/live/cockpit/onchain-fetcher.mjs`（`LbPair`、`BinArray`、Token-2022 转账税/TransferHook/FreezeAuthority 安全门禁）
- **Meteora 指令拼装与报文校验**：`research/live/cockpit/tx-xray.mjs`、`research/live/build-local-open.mjs`、`research/integer.mjs`
- **固定 IDL 与离线 SDK**：`data/raw/dlmm-idl.json`、`data/vendor/`（`@meteora-ag/dlmm@1.9.15`）

---

## 2. 分窗口实施任务清单（共 3 个阶段 / 5 个独立 Task）

### 阶段一（窗口 1）：剥离纯净单策略内核 + 链上真实账本对账（不广播真钱）

#### Task 1：抽离纯净单策略实盘决策内核
- **新建模块**：`research/live/executor/positive-ev-policy.mjs` 及单测 `research/live/executor/positive-ev-policy.test.mjs`
- **开发要求**：
  1. 复用 `auto-hunter.mjs` 已验证的分类、链上 `BinArray` 活跃带外部流动性计量与迎风 M-矩阵 Feynman-Kac 求解器，剥离 5 策略竞技场耦合逻辑；
  2. 仅准入 `MEME_VETERAN` 与 `COINTEGRATED_MAJOR`；强制搜索区间限制在 `4 <= binCount <= 24` 且完全落在已解码 `market.binMap` 内；
  3. 仅生成纯 SOL 单边 `SPOT` 买墙计划（`lowerBinId = activeId - binCount`, `upperBinId = activeId - 1`, `amountX = 0`）；
  4. 支持直接基于实时链上采样 Slot 价格序列独立计算因果 `VR(4)`、路径效率、波动率 `sigma1h`、`kappa1h` 与 30s 毒流（摆脱对 Meteora 外部 HTTP K 线接口延迟的强依赖）；
  5. 明确输出 4 种标准化决策信号：`OPEN_PURE_SOL_BID`、`HOLD_IN_RANGE`、`HARVEST_BOUNCE_PURE_SOL`（反弹重回上方且仓内已 100% 兑回纯 SOL 锁利）、`STOP_LOSS_BREAKDOWN`（`activeId < lowerBinId` 破位或毒流/趋势破裂立即撤池止损）。
- **验收标准**：
  - `node --test research/live/executor/positive-ev-policy.test.mjs` 100% 通过（覆盖 `STONK/SOL` 与 `WBTC/SOL` 盘整准入、`JUP/SOL` 拥挤池拒单、新土狗与稳定币拒单、`binCount <= 24` 约束、破位与止盈信号）。

#### Task 2：实现链上真实账本对账器（Truth-from-Chain）
- **新建模块**：`research/live/executor/chain-reconciler.mjs` 及单测 `research/live/executor/chain-reconciler.test.mjs`
- **开发要求**：
  1. 彻底摒弃影子模式的内存推算账本，以链上真实账户状态为唯一事实源；
  2. 给定钱包 `PublicKey`，通过批量 RPC 一次性读取并解码：
     - 原生 `SOL` lamports 与 `WSOL` ATA 余额；
     - 钱包名下全部存活 Meteora `Position / PositionV2` 账户（精确还原所属 `lbPair`、`lowerBinId`、`upperBinId`、各 Bin `liquidityShares` 对应的真实 `amountX / amountY`、链上真实待领 `feeX / feeY`、锁仓账户租金 `rentLamports`）；
     - 钱包名下所有非零 Token X ATA（用于崩溃重启后自动发现未卖完的残留代币）。
  3. 输出确定性的全钱包 SOL 净值快照（`totalNavSol`），支持进程任意时刻 `kill -9` 重启后零误差恢复全部持仓状态。
- **验收标准**：
  - 单测模拟完整链上账户字节解码与重启恢复 100% 通过，并确保原有 `node research/test.mjs` 零回归。

---

### 阶段二（窗口 2）：单笔原子开平仓签名器 + Jupiter 止损路由 + 一键清仓急救工具

#### Task 3：Meteora 单笔原子交易执行器与 Position 密钥持久化
- **新建模块**：`research/live/executor/tx-executor.mjs` 及单测 `research/live/executor/tx-executor.test.mjs`
- **开发要求**：
  1. **Position Keypair 先落盘后广播**：建仓前生成 `Position Keypair`，必须先以 `0600` 权限原子写入 `data/live-executor/positions/<positionPubkey>.json` 再发交易，杜绝进程崩溃丢私钥导致无法 `close_position` 退回 `0.0574 SOL` 租金；
  2. **单笔原子建仓（`<= 24` 格）**：单笔 V0 交易打包 `ComputeBudget` + 按需创建/充值 `WSOL` ATA + `initialize_position` + `add_liquidity_by_weight`（纯 Y 侧 SOL），校验序列化长度 `<= 1232 bytes`，设置严格 `maxActiveBinSlippage`；
  3. **单笔原子撤池退租**：单笔 V0 交易打包 `remove_liquidity_by_range(10000 bps)` + `claim_fee` + `close_position`（兼容 SPL Token 与 Token-2022 `v2` 指令，当场收回 `0.0574 SOL` 租金）；
  4. **安全广播与幂等重试**：拉最新 `getLatestBlockhash` → **强制 `simulateTransaction` 预演（`err !== null` 直接中止）** → 动态优先费估算 → `DRY_RUN=true` 时到此返回预演回执；`LIVE_TRADING_ARMED=true` 时签名发送并监听确认，若 Blockhash 过期重试前必须先查链上 `Position` 是否已存在，严防重复开双仓。
- **验收标准**：
  - 单测 + 主网只读 `DRY_RUN=true` `simulateTransaction` 验证：序列化包 `<= 1232 bytes`、幂等防双开、Token/Token-2022 撤池退租指令 100% 校验通过。

#### Task 4：Jupiter 全网聚合止损清仓器 + 一键紧急全平 CLI
- **新建模块**：`research/live/executor/jupiter-liquidator.mjs`、`scripts/emergency-flatten.mjs` 及单测
- **开发要求**：
  1. 破位撤池拿到 Token X（或对账发现残留 Token X ATA）后，严禁只砸当前单池，统一调用 Jupiter Swap API 聚合全网流动性（Meteora + Raydium + Orca）换回 `SOL`；
  2. 支持最大滑点上限保护、大单冲击过高时自动分 2～3 笔拆单出清，并在 Token X 余额归零后自动 `closeAccount` 回收 `0.00203 SOL` ATA 租金（WSOL 保留或解包回原生 SOL）；
  3. 提供独立急救脚本 `node scripts/emergency-flatten.mjs [--dry-run | --execute]`：一键扫描钱包所有 Meteora 存活仓位与残留山寨币，全自动撤池、领费、退租、走 Jupiter 清回 `100%` 纯 SOL。
- **验收标准**：
  - 单测覆盖拆单、滑点保护、ATA 关户退租逻辑；`node scripts/emergency-flatten.mjs --dry-run` 正常跑通。

---

### 阶段三（窗口 3）：WebSocket 秒级止损守护进程 + 硬熔断护栏 + `2~5 SOL` 小资金灰度

#### Task 5：WebSocket 秒级监听、硬熔断风控（Kill-Switch）与实盘守护进程
- **新建模块**：`research/live/executor/live-daemon.mjs`、`research/live/executor/risk-guard.mjs`、`scripts/deploy-live-executor.sh`
- **开发要求**：
  1. **WebSocket 秒级破位响应**：对所有当前持仓池的 `LbPair` 账户开启 WebSocket `onAccountChange` 实时订阅——一旦链上 `active_id < lowerBinId`（破位）或 `active_id > upperBinId`（反弹吃满纯 SOL），**1 秒内立即触发撤池 + 结算 / Jupiter 止损**，不等待定时轮询；10 秒定时心跳仅作断线重连兜底；
  2. **硬风控护栏（`risk-guard.mjs`）**：
     - `MAX_TOTAL_DEPLOY_SOL`（默认硬上限 `3.0 SOL`）、`MAX_SOL_PER_POSITION`（默认硬上限 `1.0 SOL`）、`MAX_CONCURRENT_POSITIONS`（默认 `2`）；
     - **单日最大回撤硬熔断** `MAX_DAILY_DRAWDOWN_PCT = 3.0%`：以链上真实总 SOL 净值为准，单日回撤触线立即自动执行 `emergency-flatten` 全平回纯 SOL，并写入 `.killswitch` 锁文件永久停机等待人工核查；
     - 连续 `3` 次链上交易执行失败或 RPC 断连超 `60s` 自动暂停开新仓并告警；
  3. **实盘对账账本与 Telegram 推送**：每笔完整交易写入 `data/live-executor/realized-ledger.jsonl`（对比模型预期日化 EV vs 链上真实收回 SOL 净盈亏、真实滑点、真实 Gas 与租金回收），并支持 Telegram Bot 实时推送开仓/止盈/止损/熔断消息。
- **验收标准**：
  1. 全量单元测试与 E2E 测试 100% 通过；
  2. 先在专属 RPC 下以 `DRY_RUN=true` 连续运行 `>= 2 小时`，确认 WebSocket 订阅稳定、`simulateTransaction` 预检零异常；
  3. 转入 `2 ~ 3 SOL` 小资金开启灰度实盘（单仓 `0.5 ~ 1.0 SOL`），逐笔核对链上真实净值守恒。
