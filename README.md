# Dynamic-DLMMIP

**Solana Meteora DLMM 动态自适应做市（Adaptive LP）量化研究、128-bit 精确整数账本模拟与 GPU 跨池回测系统。**

---

## 项目简介

`Dynamic-DLMMIP` 面向 Solana 链上 **Meteora DLMM / DLMM V2** 集中流动性池，构建从**真实链上全 Bin 快照采集 → 因果特征与状态识别 → 动态库存预算与候选形态规划 → 多情景风险调整效用寻优 → 128-bit Q64 精确整数账本（Paper Trading） → GPU + 多核并行样本外回测与 O01–O07 消融诊断**的端到端量化研究体系。

- **双端 1:1 数学等价**：JavaScript 实时决策引擎（`research/engine/`）与 Python 离线/GPU 回测引擎（`a100_research/`）逐公式、逐断言严格对齐。
- **协议级 128-bit 账本精度**：复刻 Meteora SDK 的 Q64.64 定点价格与 128-bit 流动性份额及费用累加器（`feeXPerToken` / `feeYPerToken`），原生兼容 SOL（9 位精度）与 USDC/USDT（6 位精度）计价，杜绝K线近似误差与浮点灰尘越界。
- **零未来信息泄漏**：全部行情输入、成交量反推、逆向选择（Markout）与经验分位路径均严格遵循因果时间戳与 Slot 顺序。

---

## Dynamic LP 核心算法架构

Dynamic LP 本质上是**带离散 Bin 份额约束与非对称库存风险的随机动态资产配置问题**，而非传统 K 线方向预测。每次真实链上快照到达时，引擎按以下六层流水线完成闭环决策与账本结算：

```mermaid
flowchart TD
    A["1. 链上全量快照与因果特征提取 (Q64.64 价格 · 全 Bin 储备 · 动态费率 · 自适应 8-Bin 退出深度)"] --> B["2. M01/M02 市场状态与毒性门禁 (归一化波动率 · 趋势效率 E · 30s 因果 Swap Markout)"]
    B --> C{"准入判定"}
    C -- "STRESS / DEAD_RANGE / 超限" --> D["保护性动作 (NO_LP / HOLD / REMOVE_AND_HOLD)"]
    C -- "HEALTHY_RANGE / UPTREND / DOWNTREND" --> E["3. M03-M07 五维风险预算与 55+ 候选形态 (Spot/Curve/Bid-Ask/Hybrid · 活跃 Bin 整数比例对齐 · 10% 份额溢出重分配)"]
    E --> F["4. O01/O03 因果情景与费率预测 (滚动历史分位路径 q10-q90 · 链上累加器真实分红反推流量 · 多轮换手缩放)"]
    F --> G["5. CVaR 风险调整效用与换仓门禁 (E[ΔAlpha] - λ·CVaR_β - κ·库存偏离² · 冷却与周转率门槛)"]
    G --> H["6. 128-bit Q64 精确整数账本与归因 (10s 意图延迟重验 · 稀释修正 Q64 Fee 结算 · Fee/IL/Cost 精确拆分)"]
```

### 第一层：链上观测归一化与自适应退出深度（Input & Depth Proxy）
- **Q64.64 精确标价**：直接读取目标池 Active Bin 的链上定点价格：
  $$P = \frac{\text{priceQ64Raw}}{2^{64}} \times 10^{\text{decimalsX} - \text{decimalsY}}$$
- **自适应买盘退出深度（P0 宽步长校准）**：按池步长自适应扫描 $\max(200\text{ bps}, \min(1000\text{ bps}, 8 \times \text{binStep}))$ 价格带内全部买盘 Bin（跳过空 Bin 间隙）的真实 Quote 储备总额，解决宽步长池（如 `100 bps`）因固定 `-2%` 仅看 2 个 Bin 导致的容量误杀。
- **链上累加器因果流量恢复（P1 无偏流量）**：利用相邻快照间各 Bin 的 `feeXPerTokenRaw` / `feeYPerTokenRaw` 真实链上增量与总供给，按 128-bit SDK 移位公式精确反算真实计费成交额，既能在 RPC 漏采交易时恢复真实流量，又能抑制虚高毛成交额带来的费率高估。

### 第二层：市场状态分类与逆向选择防御（Regime & Markout Gate）
基于滚动因果价格序列计算对数收益 $r_t = \ln(P_t / P_{t-1})$、累计趋势 $T = \sum r_t$、时间归一化波动率 $V$ 与路径效率 $E = |\sum r_t| / \sum |r_t|$，叠加 **30 秒滚动因果 Swap Markout** 识别毒流方向：
- **`HEALTHY_RANGE`**：双侧自由竞争候选形态；
- **`UPTREND` / `DOWNTREND`**：非对称收缩逆势侧敞口（如 `DOWNTREND` 下强制 `bidFraction = 0`，仅允许已有现货挂 Ask 减仓收息）；
- **`TOXIC_BID` / `TOXIC_ASK`**：当 30s 成交后价格逆向偏移跌破 `-toxicMarkoutBps` 阈值时，自动封锁对应方向的被动挂单；
- **`DEAD_RANGE` / `STRESS`**：低活跃度观望等待，或触发单步/累计暴跌阈值时紧急保护性撤池（`REMOVE_AND_HOLD`）。

### 第三层：五维风险预算与整数可行候选集（Risk Cap & Candidate Shapes）
1. **五重最坏情况 Bid 预算上限（`bidCap`）**：假设所有 Bid 挂单全部被砸穿成风险代币 $X$，计算转换后最坏库存 $X_{\text{post}} = X + \sum (y_i / p_i)$ 及压力跌幅 $(1 - \text{stressDrop})$ 下的资产净值 $V_s$，取以下五项上界的最小值：
   - 钱包最小现金储备硬约束（$Y_{\text{wallet}} - \text{minSolReserve}$）；
   - 最大代币持仓上限（$\text{maxInventoryTokens}$）；
   - 最坏库存价值占比上限（$\text{maxInventoryRatio}$）；
   - 自适应买盘退出深度剩余名义容量（`EXIT_CAPACITY`）；
   - 极端压力测试最大允许亏损额（$\text{maxLossSol}$）。
2. **55+ 多形态参数化候选池**：在同一策略生命周期内生成 `Spot`（均匀）、`Curve`（高斯近端集中）、`Bid-Ask`（抛物线双端防御）、`Hybrid`、`Asymmetric`（指数偏度）及 `Hybrid Grid`（$5 \times 5$ 双侧 $\alpha$ 网格）共 55 种开/换仓候选，连同 `NO_LP`、`HOLD`、`REDUCE(50%)`、`REMOVE_AND_HOLD` 同台评估。
3. **协议级可映射性修正（O04）**：
   - **活跃 Bin 精确整数比例对齐**：对双资产混合的 Active Bin 执行整数比例对齐（满足 $|\Delta x \cdot Y - \Delta y \cdot X| \le \max(X, Y)$ 及 IEEE-754 精确舍入回跳校验），遇单侧灰尘残余自动无损回退至两侧单边 Bin；
   - **单 Bin 10% 份额上限溢出重分配**：对超出外部池深度 `10%` 上限或存在限价挂单（`blockedBins`）的浅 Bin 自动截断，并将溢出资金按目标权重同侧重分配至深流动性相邻 Bin。

### 第四层：因果经验路径与多轮换手费率预测（Scenario & Fee Forecast）
- **因果滚动经验分位路径（O01 / P2）**：当连续观测片段积累充足历史样本后，严格从 `<= 当前时刻` 的已完成历史窗口提取 `(q10, q30, q50, q70, q90)` 真实 Bin 偏移分位轨迹；样本预热期自动回退至波动率自适应振幅 $A = \text{clip}(\text{round}(V / \ln(1+s)), 2, 8)$ 的 5 条概率加权基准路径（`range / up / down / whipsaw / stress`）。
- **跨越 Bin 成交分摊与多轮换手缩放（O03 / O05）**：
  - 将每步预测成交额均匀分摊至价格路径跨越的全部真实有深度 Bin（宽步长静止步自动执行邻近 3-Bin `[0.25, 0.50, 0.25]` 弥散），并对长预测窗口施加均值回归衰减；
  - 在高换手池（单步成交额超过 Bin 外部深度 50%）启用 `intraStepChurn` 双向换手计费，使长周期手续费预测真实反映多轮换手收益，同时严格限制净库存转换不超过单侧本金上限。

### 第五层：CVaR 风险调整效用函数与换仓门禁（Utility & Hurdle）
在全部预测情景上运行前向虚拟仿真，按相对**同终点价格下原始资产持有（HODL）**的超额收益与路径尾部风险打分：

$$U(a) = \mathbb{E}[\Delta \text{Alpha}(a)] - \lambda \cdot \text{CVaR}_{\beta}\big(L_{\text{alpha}}(a)\big) - \kappa \cdot \mathbb{E}\Big[(R_{\text{terminal}}(a) - R_{\text{target}})^2\Big]$$

- $\mathbb{E}[\Delta \text{Alpha}(a)]$：扣除操作成本与无常损失后的期望增量净超额收益；
- $\text{CVaR}_{\beta}(L_{\text{alpha}})$：情景运行途中相对静态持仓的最大超额回撤（Alpha Shortfall）的条件风险价值（默认 $\beta = 0.95$）；
- $(R_{\text{terminal}} - R_{\text{target}})^2$：终点风险代币库存比例偏离目标值（默认 `0.45`）的二次惩罚；
- **反过度交易门禁**：候选动作不仅需跑赢 `NO_LP / HOLD` 基准超过动态门槛 `minImprovementSol + referenceUncertainty`，换仓（`REPOSITION`）还须通过配对情景净收益对比（`compareWithHold`）、冷却时间（`cooldownSeconds`）、最大换仓次数与累计周转率（`maxTurnoverSol`）四道门禁。

### 第六层：128-bit Q64 精确整数账本与 GPU 多核验收（Ledger & A100 Pipeline）
1. **Paper 128-bit 精确账本（`ledger.py` / `paper-share-core.mjs`）**：
   - 持仓期间严格依据虚拟份额 `shareRaw` 与链上 Bin 供给 `liquiditySupplyRaw` 计算本金转换；
   - 手续费按两端供给中点稀释修正后的 `feePerToken` 增量与 SDK 双重右移公式 `((share >> 64) * deltaGrowth) >> 64` 逐快照精确入账，**绝不将模型预测费用混入实测收益**；
   - 支持意图延迟重验（默认 `10s` 后在新快照上二次核验风控与份额可行性再成交）。
2. **两阶段 GPU + 多核并行跨池评测（`a100_research`）**：
   - **Stage 1（GPU 向量化初筛）**：Latin-Hypercube 采样生成 **512 组**超参网格，在 PyTorch CUDA（A100 / L4 / T4）上数秒内完成全量并行初筛；
   - **Stage 2（多核零拷贝精确复核 + O01–O07 消融）**：通过 `fork` 多进程并行在 128-bit 精确账本上跑完 `Train / Validation / Frozen Test` 样本外验证，对比事后静态/动态 Oracle 经济上界，输出单池诊断报告及全 CA 跨池排行榜 `portfolio_summary.md`。

---

## 目录结构与模块职责

| 目录 / 模块 | 职责说明 |
|---|---|
| `research/engine/`、`research/engine.mjs` | JavaScript 核心数学引擎：状态分类、风险预算、情景预测、CVaR 效用评估与决策 |
| `research/integer.mjs` | Q64.64 与 128-bit 精确整数运算核对内核 |
| `research/live/` | 实时链上快照归一化、Paper 精确份额账本生命周期管理与本地可视化 Web 终端 |
| `a100_research/` | Python 1:1 对齐引擎、Parquet 数据仓、GPU 512 组参数初筛、多核并行复核与 O01–O07 消融诊断 |
| `docs/` | 核心数学推导规范、业务准入门禁与联调手册（详见 [算法原理与优化路线](docs/dynamic-lp-algorithm-and-roadmap.md)） |
| `scripts/` | 本地配置初始化（`init-live-configs.sh`）与实时服务健康检查（`status-live.sh`） |
| `legacy_v0/` | 早期归档的 OHLCV K 线近似探索原型（与主线精确 Bin 账本完全隔离） |

---

## 快速开始

### 1. 本地实时 Paper 研究终端一键启动

```sh
./start.sh
```

- 自动平滑停止本仓库旧进程后依次启动采集服务与 Web 终端（默认地址：`http://127.0.0.1:8790`），运行日志保存在 `data/run-logs/`。
- 在终端页面可随时点击 **导出联调日志**（或访问 `/api/terminal/diagnostics?pool=POOL_ADDRESS`）导出脱敏后的池状态、账本明细与候选拒绝原因。

### 2. 离线引擎与双端 1:1 对齐测试（无需 RPC）

```sh
# JavaScript 策略引擎与 Paper 精确账本测试套件（207 项断言）
node research/test.mjs
node --test research/engine-*.test.mjs research/live/*.test.mjs

# Python 双端对齐与端到端回测流水线测试（18 项套件）
.venv/bin/python3 -m unittest discover -s a100_research/tests -t . -p 'test_*.py' -v
```

### 3. Google Drive / Colab GPU 全 CA 批量回测（`a100_research`）

```sh
# 扫描 Google Drive 中的数据集（自动兼容 datasets* 目录）
python3 -m a100_research.cli inspect --drive-root "/path/to/MeteoraResearch"

# 一键多核并行评测全部达标 CA 并生成跨池排行榜 portfolio_summary.md
python3 -m a100_research.cli run \
  --study-root "/path/to/MeteoraResearch/datasets/<study-id>" \
  --output-dir "/path/to/MeteoraResearch/a100_reports" \
  --cache-dir "/tmp/dlmm_cache" \
  --device auto \
  --all-pools \
  --min-snapshots 200 \
  --max-configs 512 \
  --top-k 8 \
  --purge-seconds 180 \
  --workers 0
```

在 Google Colab 中可直接打开 `a100_research/colab_a100_runner.ipynb`（未配置私有库 Token 时会自动回退读取 Google Drive 同步的代码镜像）。

---

## 许可证

MIT License.
