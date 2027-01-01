# 肥鱼钱包（`dsh-cashbook`）

面向 [DeepSeek Harness](https://www.deepseek.com/harness/)（DSH）的本地个人记账、预算与信用卡还款提醒插件。

> **非 DeepSeek 官方出品的社区插件。** 本插件只做记账、预算和提醒，**不连接银行卡扣款、不发起真实转账、不托管任何支付密码或私钥**。

## 功能特点

- **中文名称与原创图标**：插件管理卡片、搜索联想与左侧栏显示「肥鱼钱包」，配套原创「三卡叠层 ¥」矢量图标（多账户卡包意象，几何圆角矩形拼装，MIT 许可，无第三方素材版权风险）。
- **左侧栏只读看板**：Web / 桌面端左侧栏提供「肥鱼钱包」图标入口，点击打开只读账本看板（本月收支与结余、预算进度条、各账户余额与信用欠款、未来 30 天账单提醒、最近交易）。看板接口走宿主 WebServer 默认会话鉴权（`required`），仅响应 GET 且禁用缓存。
- **本地账本**：数据保存在本机的 SQLite 数据库中，不依赖第三方云账本服务。
- **确定性算账**：大模型只负责理解自然语言并提交结构化参数，金额存储、加减求和、余额与预算计算全部由本地内核完成（金额统一用整数“分”存储，避免浮点误差）。
- **写操作原生审批**：记账、修改账户、设置预算默认都需要用户在宿主弹出的确认框中点击批准后才执行，防止模型理解偏差直接改账。
- **幂等防重**：每笔交易要求传入唯一 `idempotency_key`，同一笔请求重试不会重复扣款。
- **错账可更正（v0.3.0）**：支持修改交易、作废（软删除并记录原因，可恢复）——作废后余额与统计自动排除该笔，账本保留完整审计痕迹。
- **余额校准 / 对账（v0.3.0）**：告知账户实际余额后按差额生成“余额调整”交易，只改余额，不计入收入、支出与预算。
- **定期记账规则（v0.3.0）**：房租、工资、订阅扣款等按月自动入账（幂等补齐，未到记账日不会提前生成）。
- **分类规范化与别名（v0.3.0）**：内置常用收支分类与口语别名（“吃饭”“外卖”自动归并到“餐饮”），支持自定义分类与追加别名。
- **条件查询与导出（v0.3.0）**：按日期、类型、分类、账户、关键词组合查询；可导出 CSV（带 BOM，Excel 直接打开）或 JSON，拒绝覆盖已有文件。
- **隐私与上下文友好**：月度查询默认只返回聚合统计（不发送商户明细）；明细查询默认对商户名打码（如 `麦***厅`）。

## 环境与兼容性

- DSH：`>=0.4.0-rc.1 <0.5.0`（已在 `0.4.0-rc.2` 实测加载与工具调用）
- Node.js：`^22.13.0` 或 `>=24.0.0`（使用内置 `node:sqlite`，无需 C++ 编译工具链）

## 安装

### 方式一：从 npm 安装（推荐）

```bash
dsh plugin --profile <你的profile名> add dsh-cashbook
```

安装后重启对应的 DSH 宿主（或按宿主提示热加载），即可在对话中使用。

### 方式二：从 GitHub 安装

本包是纯 JavaScript（ESM）实现，仓库根目录直接提供运行文件，不需要安装时的编译构建脚本：

```bash
dsh plugin --profile <你的profile名> add github:shuxidemosheng/dsh-cashbook
```

建议生产使用时锁定具体 commit：

```bash
dsh plugin --profile <你的profile名> add github:shuxidemosheng/dsh-cashbook#<commit-sha>
```

> 安全提示：安装任何 DSH 插件都等于在本机以你的用户权限运行第三方代码（可读写文件、访问网络）。安装前请阅读源码。

## 可用工具（共 13 个）

| 工具名 | 类型 | 作用 |
| --- | --- | --- |
| `cashbook_accounts` | 只读 | 查询账户余额 / 信用账户当前欠款 / 可用额度 / 账单日与还款日 |
| `cashbook_manage_account` | 写（需审批） | 新建账户（`cash` / `bank` / `credit` / `other`）或修改资料、归档账户（不物理删除历史） |
| `cashbook_record` | 写（需审批） | 记支出（`expense`）、收入（`income`）或转账（`transfer`） |
| `cashbook_summary` | 只读 | 按月查询收入、支出、净结余、余额校准净影响、分类排行与预算执行进度 |
| `cashbook_recent` | 只读 | 查看最近 N 笔明细（1~50 条，商户名默认脱敏） |
| `cashbook_budget` | 查询只读 / 设置需审批 | 查看（`list`）或设置（`set`）月度分类预算或总预算（`*`） |
| `cashbook_bills` | 只读 | 查询未来 N 天（1~90 天）内的信用卡账单日与还款日，适合配合定时任务提醒 |
| `cashbook_edit_record` | 写（需审批） | 修改交易（`update`）、作废（`void`，必须填原因）、恢复（`restore`） |
| `cashbook_reconcile` | 写（需审批） | 余额校准：按用户给出的实际余额生成“余额调整”交易，不计入收支统计 |
| `cashbook_recurring` | `list` 只读，其余需审批 | 定期记账规则：查看、新增、修改、删除、同步补齐到期交易（`sync`） |
| `cashbook_category` | `list` 只读，其余需审批 | 查看分类与别名、新增自定义分类（`add`）、给已有分类追加别名（`alias`） |
| `cashbook_query` | 只读 | 按日期范围、类型、分类、账户、关键词组合查询流水（含全部匹配记录合计） |
| `cashbook_export` | 写（需审批） | 导出有效交易为 CSV 或 JSON 文件（绝对路径，拒绝覆盖已有文件） |

### 记账口径说明

- **转账（`transfer`）不算支出也不算收入**。例如刷信用卡消费 200 元记一笔 `expense`（账户为信用卡），月底用储蓄卡还信用卡 200 元记 `transfer`（`from_account` 为储蓄卡、`to_account` 为信用卡），不会把这笔消费重复统计成第二笔支出。
- **信用账户净额约定**：信用账户内部 `balance_cents` 为净资产（负数绝对值代表当前欠款），工具界面与渲染文本会直接展示“当前欠款 ¥xx”。
- **作废（`void`）不删除记录**：作废交易保留在数据库中并可恢复，但余额、统计、查询与导出都会自动排除它。
- **余额调整（`source = reconcile`）不计入收支与预算**：对账产生的差额交易只改变账户余额，月度汇总里单独以 `adjustment_cents` 给出净影响。
- **旧账本自动升级**：打开 v0.1 / v0.2 创建的账本时会自动补齐新列与新表（幂等迁移），历史数据不变。

## 配置

默认配置由插件 `Config` schema 自动填充，通常不需要额外配置。如需自定义，在对应 profile 的 `cordis.patch.yml` 中覆盖 `cashbook` 行（注意 DSH 的 patch 会整体替换该行的 `config`，请把需要保留的键一并写全）：

```yaml
- id: cashbook
  name: dsh-cashbook
  config:
    # 账本 SQLite 文件路径；留空默认存到 $DSH_HOME/cashbook/cashbook.sqlite（未设 DSH_HOME 时为 ~/.dsh/cashbook/...）
    dbPath: ""
    # 当前版本仅支持 CNY
    currency: "CNY"
    # 是否要求写操作弹审批确认（强烈建议保持 true）
    requireApproval: true
```

## 数据隐私与备份须知

- **本地保存不等于完全离线**：账本文件保存在本机，但当模型调用查询工具时，工具返回的结果会进入当前会话所选模型的上下文（发送给模型服务方）。`cashbook_summary` 只返回聚合数字、`cashbook_recent` 默认脱敏商户名就是为了缩小这个暴露面。（左侧栏看板是给本人浏览器界面看的，因此商户名不做打码，且不会进入模型上下文。）
- **备份请使用 SQLite 在线导出，不要直接复制 `.sqlite` 文件**：数据库默认运行在 WAL（Write-Ahead Logging）模式下，近期写入可能还在旁边的 `-wal` 文件中。需要手动备份时可在 SQLite 客户端对账本执行 `VACUUM INTO '目标路径.sqlite'`，生成一致性副本。
- **卸载插件**：`dsh plugin --profile <你的profile名> remove dsh-cashbook`（卸载插件不会自动删除账本文件）。

## 开发与测试

```bash
git clone https://github.com/shuxidemosheng/dsh-cashbook.git
cd dsh-cashbook
npm install
npm test
```

测试基于 Node 内置测试运行器（`node:test`），覆盖金额精度、收支与信用还款口径、幂等去重、预算计算、备份一致性、旧账本迁移、编辑/作废/对账/定期规则/分类别名/条件查询/导出与审批门禁逻辑，测试过程不会删除任何文件。

## License

MIT
