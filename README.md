# Dynamic-DLMMIP

**Solana Meteora DLMM 动态自适应做市（Adaptive LP）量化研究、128-bit 精确整数账本模拟与 GPU 跨池回测系统。**

---

## 项目简介

`Dynamic-DLMMIP` 面向 Solana 链上 **Meteora DLMM / DLMM V2** 流动性池，提供从**真实链上快照采集 → 市场状态识别 → 动态区间/形态规划 → 128-bit Q64 精确整数份额账本（Paper Trading） → A100/L4 GPU 大规模参数寻优与 O01–O07 算法消融诊断**的一体化闭环研究框架。

核心设计原则：
- **协议级账本精度**：严格对齐 Meteora SDK 的 Q64.64 定点价格与 128-bit 份额/手续费累加器（`feeXPerToken` / `feeYPerToken`），支持 SOL（9 位精度）与 USDC/USDT（6 位精度）双计价体系，杜绝浮点虚增收益与灰尘越界。
- **双端 1:1 数学对齐**：JavaScript 实时引擎（`research/engine/`）与 Python 离线/GPU 回测引擎（`a100_research/`）保持逐逻辑、逐单测 1:1 等价。
- **严苛样本外门禁**：内置时间序列 `Train / Validation / Frozen Test` 隔离切分（带 Purge 缓冲窗口）、事后静态/动态 Oracle 经济上界测算及 O01–O07 结构瓶颈定位，防止单日短窗口过拟合。
- **安全边界**：本地研究终端与回测管线仅操作虚拟资金账本（Paper Mode），不签名、不广播真实链上交易，绝不将私钥或 RPC 凭证写入仓库与报告。

---

## 核心业务契约

1. **研究目标**：基于真实 Meteora 池快照与链上成交事件，持续提升单一 **Adaptive 动态 LP 策略**扣除无常损失（IL）与操作成本后的风险调整净超额收益（`Net Alpha` vs `HODL` 及静态 `Spot / Curve / Bid-Ask` 对照基准）。
2. **数据源优先级**：优先采用 Meteora SDK + Solana RPC 获取真实的池账户、Bin 储备、流动性份额与链上费率状态；缺失观测保持 `null` 并降低置信度，绝不伪造价格或成交量。
3. **单一自适应生命周期**：Spot、Curve、Bid-Ask、Hybrid、Asymmetric 与 Hybrid Grid 均作为同一 Adaptive 策略内部的候选流动性形态参与效用竞争，结合市场状态（`HEALTHY_RANGE`、`UPTREND`、`DOWNTREND`、`DEAD_RANGE`、`STRESS`）、30s 因果逆向选择（Markout）与退出深度约束，动态执行 `OPEN`、`HOLD`、`REDUCE`、`REPOSITION`、`REMOVE_AND_HOLD` 或 `NO_LP`。
4. **账本与风控铁律**：任何开仓或换仓候选必须通过单 Bin 外部流动性参与上限（默认 `<= 10%`）、自适应买盘退出深度校验、最小现金储备（`minSolReserve`）、最坏库存比例与压力跌幅损失约束。

---

## 目录结构与模块职责

| 目录 / 模块 | 职责说明 |
|---|---|
| `research/engine/`、`research/engine.mjs` | 核心数学策略引擎：市场状态分类、风险预算、情景预测、效用评估与动作决策 |
| `research/integer.mjs` | Q64.64 与 128-bit 精确整数核对内核 |
| `research/live/` | 实时链上快照归一化、Paper 精确份额账本生命周期管理与本地可视化 Web 终端 |
| `a100_research/` | Python 1:1 对齐引擎、Google Drive Parquet 数据仓、GPU 512 组参数筛选、多核并行精确复核与全 CA 汇总报告 |
| `docs/` | 核心数学推导规范、业务准入门禁与联调运行手册（详见 [算法原理与优化路线](docs/dynamic-lp-algorithm-and-roadmap.md)） |
| `scripts/` | 本地配置初始化（`init-live-configs.sh`）与实时服务健康检查（`status-live.sh`） |
| `legacy_v0/` | 早期归档的 OHLCV K 线近似探索原型（与主线精确 Bin 账本完全隔离） |

---

## 快速开始

### 1. 本地实时 Paper 研究终端一键启动

在仓库根目录执行：

```sh
./start.sh
```

- 默认使用现有配置及 `8788 / 8790` 端口，自动平滑停止本仓库旧进程后依次启动采集服务与 Web 终端（默认访问地址：`http://127.0.0.1:8790`），日志输出至 `data/run-logs/`。
- 在终端页面可随时点击 **导出联调日志**（或请求 `/api/terminal/diagnostics?pool=POOL_ADDRESS`）获取脱敏后的池状态、账本快照与最近候选拒绝原因。

### 2. 离线引擎与双端对齐单测（无需 RPC）

```sh
# 运行 JavaScript 策略引擎与 Paper 账本测试套件
node research/test.mjs
node --test research/engine-*.test.mjs research/live/*.test.mjs

# 运行 Python 1:1 对齐测试与端到端回测流水线测试
.venv/bin/python3 -m unittest discover -s a100_research/tests -t . -p 'test_*.py' -v
```

### 3. Google Drive / Colab GPU 全池批量回测（`a100_research`）

支持直接读取 `meteora-data-collector` 冻结归档至 Google Drive 的 Zstd Parquet 数据集，使用 GPU 秒级初筛 + 多核零拷贝并行 128-bit 账本复核：

```sh
# 扫描 Google Drive 中的数据集
python3 -m a100_research.cli inspect --drive-root "/path/to/MeteoraResearch"

# 一键并行评测全部达标 CA 并生成跨池排行榜 portfolio_summary.md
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

在 Google Colab 中可直接打开 `a100_research/colab_a100_runner.ipynb`（私有库未配置 Token 时会自动无缝回退读取 Google Drive 同步的代码镜像）。

---

## 许可证

MIT License.
