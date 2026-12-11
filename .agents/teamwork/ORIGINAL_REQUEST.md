# Original User Request

## Initial Request — 2026-12-11T08:05:06Z
按以下模型分工完成 [路线1. ]：

- dev：绑定 Gemini 4 Neon (Medium)（复杂模块可改为 High），负责实现代码并跑通测试。
- reviewer：绑定 Gemini 4 Carbon，保持全新独立上下文，严格只读禁止改代码；只审需求与 git diff，按 P0/P1/P2 分级给出文件行号和修改建议。reviewer 一定要从业务角度出发考虑去审核 不要迁就历史数据

规则：存在 P0/P1 直接打回 dev 修复并复审，直到 0 个 P0/P1 且测试通过后再汇总给我。「每进入一个节点（dev 提交、reviewer 打回、复审通过），都在主对话用 2～3 句话给我同步一次当前进度。」 reviewer 只有一个 dev可以最多有4个  carbon模型只有一个

---
Quoted context from earlier in the conversation:

### 原始用户需求
> 1、把这段代码的性能提升 100 倍 
> 2、删掉一半代码，同时保留所有功能 
> 3、找出所有潜在的边界条件和逻辑漏洞 
> 4、假设你有无限时间，重新审视整个技术方案 
> 5、以顶级工程师的标准，把这个项目重新打磨一遍
> 6.bug 减少99%

### 已确认执行的 [路线1] 定义
> #### 路线 1：**Rust 统一核心引擎（兼顾顶级工程质量与 100% 现有功能/测试兼容）**
> - **怎么改**：
>   1. **砍掉手写 C `a100_research/_kernel.c`，改写为一份内存安全的零依赖 Rust 核心库（`rust_core`）**：统一实现 DLMM `u128`/`Q64.64` 精确数学 + `BinArray` 二进制零拷贝解码 + 现货/LP 报价模拟 + 策略决策/回测/Oracle DP/多线程参数扫盘（`std::thread` 多核并行，零 `unsafe` 业务逻辑）。
>   2. **一份编译产物，同时喂给 Node.js 和 Python**：
>      - 对 **Python**（`a100_research`）：导出 C-ABI `.so`，由 `a100_research/_c_kernel.py` 直接调用，回测/扫参提速 **`200x ~ 1000x`**。
>      - 对 **Node.js**（`research/` 与 `cockpit/`）：直接通过 Node 原生 N-API 符号导出 `.node` 原生插件（`process.dlopen` 加载，**不改 `package.json`、不装任何 `npm` 依赖**），实盘决策与 Cockpit 报价/解码直接走 Rust `u128`/原生浮点内核；同时保留精简的纯 JS 参考层（`~900` 行）作为无编译环境的无缝 fallback，确保 `verify-offline.mjs` 的 **91 个现有测试与纯 JS CI 100% 绿灯**。
> - **收益**：彻底消灭 C 语言内存 UB、解决 `BigInt` 慢与 GC 抖动、全链路 **`100x ~ 1000x` 提速**，且总生产代码照样砍半（`<= 8,400` 行）。

### 仓库环境、性能基线、当前工作区状态与硬契约
- **仓库路径**：`/home/antigravity/dinnelthai/Dynamic-DLMMIP`
- **环境**：已安装 `rustc 1.100.0` / `cargo 1.100.0`（`x86_64-unknown-linux-gnu`，`crates.io` 可访问）、Node.js v22.23.5（`research/live/node_modules` 已就绪）、Python `.venv`（`/home/antigravity/dinnelthai/Dynamic-DLMMIP/.venv`）。
- **当前工作区注意**：工作区内含此前未提交的中间态修改（包括待废弃的 `a100_research/_kernel.c`、`_c_kernel.py`、`warehouse.py`、`research/engine/*.mjs`、`research/live/cockpit/*`、`scripts/patch-bigint-buffer.mjs`；其中 `research/engine/forecast.mjs` 的 `_regScratch` 尚未与 `evaluation.mjs:89` 的 `fp.regimeCache` 配对）。`dev` 开始前请先检查 `git status` / `git diff` 并按路线 1 清理整合。
- **行数削减硬目标（削减 >= 50%，保持清晰可读多行代码与有意义注释，禁止压成单行乱码）**：
  - `HEAD` 基线非测试生产文件（`.mjs/.js/.py/.sh/.c/.rs/.css/.html`，排除 `data/`、`node_modules/`、`*.test.mjs`、`research/test.mjs`、`tests/`）共 `17,137` 行（纯代码 `15,929` 行）。
  - 完成后总非测试生产文件须 `<= 8,412` 行（纯代码 `.mjs/.js/.py/.sh/.rs` `<= 7,950` 行）。
- **100x+ 性能基准（预热 >= 150ms、采样 >= 300ms 公平对比 `HEAD` 实测基线，全项须 >= 100x）**：
  - JS `Engine.decide (delay=10s, short)`：基线 `27.4709 ms/op`（目标 `<= 0.27 ms/op`）
  - JS `Engine.decide (delay=10s, 1500 fills)`：基线 `115.1232 ms/op`（目标 `<= 1.15 ms/op`）
  - Cockpit `quoteSpotSwap (BUY 5 SOL)`：基线 `3.0601 ms/op`（目标 `<= 0.030 ms/op`）
  - Cockpit `quoteLpDeposit (30 bins, autoBalance)`：基线 `8.9435 ms/op`（目标 `<= 0.089 ms/op`）
  - Cockpit `BinArray decode x 60 arrays`：基线 `17.3259 ms/op`（目标 `<= 0.17 ms/op`）
  - Python `replay_segment_exact`：基线 `123.028 ms`（目标 `<= 1.23 ms`）
  - Python `screen_configs_gpu`：基线 `626.28 ms`（目标 `<= 6.26 ms`）
  - Python `compute_oracle_bounds`：基线 `242.861 ms`（目标 `<= 2.42 ms`）
- **已识别需确保修复并覆盖回归测试的业务/协议/安全漏洞参考（reviewer 还须从 DLMM 做市真实业务角度独立深挖新漏洞，不迁就历史脏数据）**：
  - 状态突变前原子校验（`applyAction`/`apply_action` 禁止扣减 `operationCostSol` 或拆仓后再因参数/状态非法抛错；`newState`/`event` 空输入与 bin 整数校验）。
  - Cockpit / Meteora DLMM 链上协议：BinArray 8 字节 Anchor discriminator + 长度 + version 校验；动态费率 `volatilityReference` 时间衰减窗口边界；`settlePositionBins` 跨 BinArray/slot 回退/粉尘截断；Token-2022 `PermanentDelegate` 风险拦截、转账费向上取整（ceiling fee）；`humanToRaw` 十进制字符串精确解析防浮点失真；`cockpit-server.mjs` 本地绑定、路径穿越与 body 大小限制；Node 22 ESM 对 CJS 包兼容。
  - Python 数据与回测层：`split_chronological` purge 防跨段未来信息泄漏；整型校验拒绝 `bool`/`float`；扫参中 `tot_y < op_cost` 禁止开仓、调仓效用门槛须满足 `cur_u + margin`。
- **必须 100% 通过的验收契约**：
  - 严禁修改 `research/live/package.json` 与 `research/live/package-lock.json`。
  - `research/engine-source-paths.mjs` 13 个路径、`createResearchEngine()` 41 个有序导出键、`Object.isFrozen(Engine.DEFAULTS) === true`、`research/engine-parity.test.mjs` 通过。
  - `node research/live/verify-offline.mjs`（91 个必测 TAP 套件零失败零跳过；所有相对 `.mjs` `import`/`export ... from` 必须保持单行匹配 `/^\s*(?:import\s+(?:[^;\n]+?\s+from\s+)?|export\s*\{[^}]*\}\s*from\s*)['"](\.{1,2}\/[^'"\n]+\.mjs)['"]/gm` 且无环；22 个 `terminalScriptNames` 与 `terminal.html` DOM ID 完整）。
  - 临时隐藏 `research/live/node_modules` 时，`paper-native-engine.yml` 的 32 个纯引擎测试仍全部通过。
  - `node --test research/live/cockpit/cockpit.test.mjs`、`.venv/bin/python -m py_compile a100_research/*.py legacy_v0/*.py`、`a100_research/tests`（含 `test_parity.py`）、`legacy_v0/tests`、`bash -n start.sh scripts/*.sh` 全部通过。
  - 进度同步要求：每进入一个关键节点（`dev` 提交、`reviewer` 打回、`reviewer` 复审通过），请及时发消息通知父对话，以便父对话用 2～3 句话向用户同步进度。

## Follow-up — 2026-12-11T10:48:48Z
继续

---
Quoted context from earlier in the conversation:

上一轮 `teamwork` 哨兵（`874c0b629e6c93b1285795540d3adafc`）及编排器（`3a7bdffd06c335f98c3af97a62684fb2`）因配额临时耗尽中断，所有之前启动的子代理均已停止，现已恢复配额，请直接基于工作区 `/home/antigravity/dinnelthai/Dynamic-DLMMIP` 内已落盘的 `.agents/teamwork/`（含 `ORIGINAL_REQUEST.md`、`teamwork_preview_orchestrator_1/plan.md` 与 `progress.md`、`dev_rust_2/`、`dev_live_noncockpit_2/`）以及 `PROJECT.md` 和 `rust_core/` 断点续跑，不要重复执行已完成的 Step 0 / Step 0b / M1a 摸底。

### 中断前检查点状态（见 `.agents/teamwork/teamwork_preview_orchestrator_1/progress.md`）
- 已完成：Step 0、Step 0b、`PROJECT.md` 架构拆解、`M1a` 初版 `rust_core`、`dev_live_noncockpit_1` 初轮整理。
- 中断时正在进行（子代理已随中断停止，需核查落盘状态后接续完成）：
  1. `M1b`（原 `dev_rust_2`）：收尾 `rust_core/src/*.rs` 性能优化（`decideBatch<=0.12ms`、`replay<=1.10ms`、`screen<=5.0ms`、`oracle<=1.8ms`；当前 `cockpit.rs`/`math.rs`/`ffi.rs` 已重构，共 `2,839` 行非测试 Rust 代码，需压至预算 `<= 2,050~2,100` 行并重编 `.node`/`.so` 验证通过）。
  2. `M4b/M2b`（原 `dev_live_noncockpit_2`）：Option B 非 Cockpit 模块与脚本精简（压至 `<= 3,150` 行可读多行代码并保持 100% 测试通过）。
- 待推进后续里程碑：
  3. `M2`：Python `a100_research` 接入 Rust C-ABI `.so`、删除手写 `a100_research/_kernel.c`、修复 Python 数据/扫参漏洞并精简行数（`<= 1,150` 行）。
  4. `M3`：JS 核心引擎 `research/engine/*` 接入 Rust `.node` + 保留精简纯 JS fallback（`<= 950` 行），确保无 `node_modules`/无原生插件环境下 32 个纯引擎测试照样通过。
  5. `M4a`：Cockpit 接入 Rust `.node` + DLMM/Token-2022 协议与 `cockpit-server.mjs` 安全漏洞修复与精简（`<= 1,200` 行）。
  6. `M5`：端到端回归测试、8 项预热公平基准全项 `>= 100x`、全仓非测试生产行数 `<= 8,412`（纯代码 `<= 7,950`，不含测试与 `.md`）、全量验收矩阵（`git diff --exit-code -- research/live/package.json research/live/package-lock.json`、`node research/live/verify-offline.mjs` 91 套测试、无 `node_modules` 32 套测试、`cockpit.test.mjs`、`py_compile`、`a100_research/tests` 含 `test_parity.py`、`legacy_v0/tests`、`bash -n`）。

### 必须严格遵守的原始用户分工与审核铁律
> 按以下模型分工完成 [路线1. ]：
> - dev：绑定 Gemini 4 Neon (Medium)（复杂模块可改为 High），负责实现代码并跑通测试。（dev 最多同时 4 个）
> - reviewer：绑定 Gemini 4 Carbon，保持全新独立上下文，严格只读禁止改代码；只审需求与 git diff，按 P0/P1/P2 分级给出文件行号和修改建议。reviewer 一定要从业务角度出发考虑去审核 不要迁就历史数据（reviewer 只有一个，carbon 模型只有一个）
> 规则：存在 P0/P1 直接打回 dev 修复并复审，直到 0 个 P0/P1 且测试通过后再汇总给我。「每进入一个节点（dev 提交、reviewer 打回、复审通过），都在主对话用 2～3 句话给我同步一次当前进度。」

## Follow-up — 2026-12-11T11:32:31Z
继续

---
Quoted context from earlier in the conversation:

刚刚在 `11:31Z` 运行环境发生自动重启（environment restarted），导致上一轮 `teamwork` 哨兵（`82eed6fa02644ce39c6af40e6fbd6be2`）与编排器（`teamwork_preview_orchestrator_2`）及其子代理（`dev_rust_3`、`dev_live_noncockpit_3`）被动终止。工作区 `/home/antigravity/dinnelthai/Dynamic-DLMMIP` 内所有文件与 `.agents/teamwork/` 检查点均完好保存，请直接从最新落盘状态无缝接续，不要重复已完成的步骤：

### 重启前最新落盘状态（详见 `.agents/teamwork/teamwork_preview_orchestrator_2/`、`dev_rust_3/`、`dev_live_noncockpit_3/`）
1. `M1b`（原 `dev_rust_3`）：
   - 已合并 `eval_t0_batch_core` 与 `eval_scenarios_batch_core` 到统一 `eval_candidates_core`，`cargo test` 7/7 通过且 Node N-API / Python C-ABI 双端 `< 1e-9` 黄金数值一致；
   - 7 项内核已有 5 项达标（`quoteSpotSwap=0.0065ms`、`quoteLpDeposit=0.0146ms`、`decodeBinArraysBatch=0.1101ms`、`rust_oracle_windows=0.8585ms`、`rust_screen_configs=4.82ms`）；
   - 待接续收尾：检查 `rust_core/src/*.rs` 当前落盘代码（4,848 行，可能做过格式化展开或重构半途），将 `decideBatch`（`<=0.12ms`）和 `rust_replay_segment`（`<=1.10ms`）优化达标，同时将 `rust_core/src/*.rs` 压至预算 `<= 2,050` 行可读多行代码，重编 `.so` 与 `research/native/dlmm_core.node` 验证通过。
2. `M4b/M2b`（原 `dev_live_noncockpit_3`）：
   - 已落盘精简 `legacy_v0/*.py` 与 `research/live/terminal-assets/{paper,shadow,performance,review,app}.js` 等部分文件；
   - 待接续收尾：核查当前 `M4b/M2b` 范围已落盘改动与行数，完成剩余非 Cockpit `research/live/*.mjs` 及 `scripts/`、`start.sh` 精简至预算 `<= 3,150` 行（纯代码 `<= 2,980` 行）并确保 `verify-offline.mjs` 相关测试 100% 绿灯。
3. 随后按 `teamwork_preview_orchestrator_2/plan.md` 顺序完成：
   - `M2`（Python `a100_research` 接 Rust `.so`、删除 `a100_research/_kernel.c`、修 `PY-1..PY-5`、压行数 `<=1,150` 行）
   - `M3`（JS `research/engine/*` 接 Rust `.node` + 精简纯 JS fallback `<=950` 行、修 `JS-1..JS-11`，确保无 `node_modules` 下 32 套纯引擎测试全过）
   - `M4a`（Cockpit 接 Rust `.node` + DLMM/Token-2022/server 修复 `CK-1..CK-9`、压行数 `<=1,200` 行）
   - `M5`（回归测试、8 项预热公平基准全项 `>=100x`、全仓非测试生产总行数 `<= 8,412` / 纯代码 `<= 7,950`、全量验收矩阵 `package*.json` 零改动 + `verify-offline.mjs` 91 套 TAP 测试 + `cockpit.test.mjs` + `py_compile` + `a100_research/tests` 含 `test_parity.py` + `legacy_v0/tests` + `bash -n`）。

### 严格遵守原始用户分工与审核铁律
> 按以下模型分工完成 [路线1. ]：
> - dev：绑定 Gemini 4 Neon (Medium)（复杂模块可改为 High），负责实现代码并跑通测试。（dev 最多同时 4 个）
> - reviewer：绑定 Gemini 4 Carbon，保持全新独立上下文，严格只读禁止改代码；只审需求与 git diff，按 P0/P1/P2 分级给出文件行号和修改建议。reviewer 一定要从业务角度出发考虑去审核 不要迁就历史数据（reviewer 只有一个，carbon 模型只有一个）
> 规则：存在 P0/P1 直接打回 dev 修复并复审，直到 0 个 P0/P1 且测试通过后再汇总给我。「每进入一个节点（dev 提交、reviewer 打回、复审通过），都在主对话用 2～3 句话给我同步一次当前进度。」

## Follow-up — 2026-12-11T13:23:18Z
用户询问当前进度（啥进度了），请汇总当前 4 条并行 dev 主线（M1b dev_rust_4、M2 dev_py_1、M3 dev_js_1、M4a dev_cockpit_1）的最新进展、已完成项及距离进入 Carbon reviewer 审核节点的剩余工作。

## Follow-up — 2026-12-11T13:31:04Z
继续吧

---
Quoted context from earlier in the conversation:

用户确认留在本对话继续，并要求：**后续汇报进度统一用 `进度：X/10` 这种简洁格式（每个关键节点：dev 提交、reviewer 打回、复审通过，用 2～3 句话同步，平时无节点变化减少冗余长文刷屏以节省主对话上下文）**。

请直接基于 `/home/antigravity/dinnelthai/Dynamic-DLMMIP` 内 `13:29Z` 暂停前已落盘的全部代码与 `.agents/teamwork/` 检查点（详见 `teamwork_preview_orchestrator_3/`、`dev_cockpit_1/`、`dev_py_1/`、`dev_js_1/`、`dev_rust_4/` 以及已完成的 `dev_m4b_{a,b,c}/handoff.md`）无缝断点续跑，不要重复已完成的工作：

### 暂停前（当前进度 6/10）已落盘状态
- **已完成（无需重做）**：
  - `PROJECT.md`、`rust_core` 底座与 `research/native/dlmm_core.node` + `libdlmm_core.so`；
  - `a100_research/_kernel.c` 已删除；
  - `M4b/M2b` 已完成 `start.sh`+`scripts/*`（239 行）、`terminal.html`+`css`（146 行）、`terminal-assets/*`（278 行）及 `live-{contract,research,paper,services,inspect}.mjs` 第一/二轮去重（`dev_m4b_{a,b,c}` 均已提交并通过 281/281 `live` 测试 + 11/11 Python 测试）。
- **需核查已落盘改动并立即并行接续收尾的 4 条主线**：
  1. `M4a`（接续 `dev_cockpit_1`）：核查已落盘的 6 个后端 `.mjs`（`.node` 接入 + `CK-1..CK-8` 修复 + 3 项基准 >100x），收尾 `public/` 前端 3 文件精简（Cockpit 总计 `<= 1,200` 行）与 `cockpit.test.mjs` 回归测试。
  2. `M1b`（接续 `dev_rust_4`）：核查 `rust_core/src/*.rs` 当前落盘改动，收尾 `decideBatch` / `rust_replay_segment` 时延优化与 Rust 非测试源码 `<= 2,050` 行精简，重编 `.so` 与 `research/native/dlmm_core.node` 并通过 `cargo test` 及双端黄金校验。
  3. `M2`（接续 `dev_py_1`）：核查 `a100_research/*.py` 当前落盘改动，完成接入 `libdlmm_core.so`、修复 `PY-1..PY-5`、精简至 `<= 1,150` 行并通过 `a100_research/tests`（含 `test_parity.py`）与 3 项 100x 基准。
  4. `M3`（接续 `dev_js_1`）：核查 `research/engine/*.mjs` 与 `research/*.mjs` 当前落盘改动，完成接入 `dlmm_core.node` + `<= 950` 行纯 JS fallback、修复 `JS-1..JS-11`（含 `evaluation.mjs` `regimeCache` 配对），通过 `research/*.test.mjs` 及无 `node_modules` 下 32 套纯引擎测试。
- **收尾与唯一 Carbon 审核闭环（7/10 -> 10/10）**：
  5. 利用首个释放的 `dev` 槽位完成 `live-{contract,research,paper,services,inspect}.mjs` 与 `legacy_v0/*.py` 终轮表驱动去重，确保全仓非测试生产总行数 **`<= 8,412` 行（纯代码 `<= 7,950` 行，保持可读多行排版与有意义注释，严禁单行堆叠乱码）**。
  6. `M5` 跑通全量验收矩阵（`package*.json` 零改动、`verify-offline.mjs` 91 套 TAP 测试、隐藏 `node_modules` 32 套测试、`cockpit.test.mjs`、`py_compile`、`a100_research/tests`、`legacy_v0/tests`、`bash -n` 及 8 项预热公平基准全项 `>= 100x`）。
  7. 启动**唯一、全新独立上下文、严格只读的 Gemini 4 Carbon `reviewer`**（从真实 DLMM 做市业务角度审核需求与全量 `git diff`，不迁就历史脏数据，按 P0/P1/P2 给出文件行号与修改建议；有任何 P0/P1 直接打回 Neon `dev` 修复并复审，直到 0 个 P0/P1 且测试全过）。

### 分工与汇报铁律
- `dev` 绑定 Gemini 4 Neon（最多同时 4 个）；`reviewer` 绑定 Gemini 4 Carbon（全流程严格只有 1 个 Carbon 模型，只读禁改代码）。
- 向父对话发送消息时，开头统一标明 `进度：X/10`，每进入关键节点（`dev` 提交、`reviewer` 打回、`复审通过`）精炼汇报，减少无节点变化的冗余心跳文本。

## Follow-up — 2026-12-11T14:30:49Z
等你到下一个节点就都提交下 换窗口

---
Quoted context from earlier in the conversation:

用户最新指令（`14:28Z`）：**「等你到下一个节点就都提交下 换窗口」**。
上一轮哨兵（`607fb6b3220325a1e0178cef30e79936`）与编排器（`teamwork_preview_orchestrator_4`）在收到用户消息时被系统挂起终止，请直接基于 `/home/antigravity/dinnelthai/Dynamic-DLMMIP` 内 `14:28Z` 已落盘代码及 `.agents/teamwork/` 检查点（`teamwork_preview_orchestrator_4`、`dev_rust_5`、`dev_cockpit_3`、`dev_py_3`、`dev_live_final_1`）接续收尾**当前这一个节点（进度 7/10）**，然后**立即提交推送到独立 Git 分支并停止所有子代理/定时任务**，以便用户切换到新对话窗口继续！

### 本轮唯一目标（到达下一个干净节点 `进度：7/10` 即刻 Commit & Push 并停机）
1. **接续收尾当前在跑的 4 路 `dev` 波次，确保无任何半成品文件且测试全绿**：
   - `M1b`（接续 `dev_rust_5`）：完成 `rust_core/src/*.rs` 去重精简（压至 `<= 2,050` 行）与性能优化，重编产出最新 `libdlmm_core.so` 与 `research/native/dlmm_core.node`，确保 `cargo test` 及 Node/Python 双端黄金校验全过。
   - `M4a Pass 2`（接续 `dev_cockpit_3`）：完成 `research/live/cockpit/**` 精简与 `quoteLpDeposit <= 0.089ms` 优化，确保 `cockpit.test.mjs` 双模式全过。
   - `M2 Pass 2`（接续 `dev_py_3`）：完成 `a100_research/*.py` 去重精简，确保 `py_compile` 与 `a100_research/tests` 双模式 29/29 全过。
   - `M4b/M2b Final`（接续 `dev_live_final_1`）：完成 `live-{contract,research,paper,services,inspect}.mjs` 与 `legacy_v0/*.py` 去重精简，确保 `verify-offline.mjs` 与 `legacy_v0/tests`、`bash -n` 全过。
   - **重要行数红线纠偏（务必写入检查点并严格执行）**：`HEAD` 基线全仓非测试生产代码仅 `17,137` 行，用户硬需求「2、删掉一半代码」要求最终全仓非测试生产代码（含 `rust_core/src/*.rs`、`research/`、`a100_research/`、`legacy_v0/`、`scripts/`、`start.sh`）总计 **`<= 8,412` 行（纯代码 `<= 7,950` 行）**！之前因过度竖排展开导致当前工作区膨胀至 ~28,000 行，精简时必须真正删除已被 `rust_core` 接管的冗余模拟代码与跨模块重复样板，采用自然紧凑的可读多行风格（禁止压成单行乱码，也禁止把简短对象/语句拆成几十行竖排膨胀）。
2. **到达该节点（4 路 `dev` 本波次交齐且基础测试校验通过、`research/live/package.json` 与 `package-lock.json` 确认零改动）后，不要在本窗口继续启动下一波或 Carbon `reviewer`，立即执行停机封存**：
   - 检查 `.gitignore` 确保排除 `rust_core/target/` 编译缓存目录（保留源码 `rust_core/src/`、`Cargo.toml`、`Cargo.lock`、`PROJECT.md`、`.agents/teamwork/` 检查点及必要产物，使新对话窗口拉取分支后可一键续跑）。
   - 切出独立新分支并提交推送至远端 GitHub（**严禁推送到 `main` 主分支**）：
     `git checkout -B wip/route1-checkpoint && git add -A && git commit -m "wip: route1 rust_core + multi-track checkpoint (7/10)" && git push -u origin wip/route1-checkpoint`
   - 确认 `git status` 干净、远端推送成功，**清理/删除所有定时触发器（cron triggers）与子代理**，向父对话汇报分支名、当前各模块实测行数/测试状态及新窗口续跑提示后结束任务。

### 汇报与模型约束
- `dev` 绑定 Gemini 4 Neon（最多同时 4 个）。
- 汇报开头统一写 `进度：X/10`，仅在完成节点提交推送后汇总回报，中间减少冗余心跳刷屏。
