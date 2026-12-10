# dsh-mysql-plugin

一个 DeepSeek Harness（DSH）插件：让 AI 在**每个对话里绑定一个本地 MySQL 数据库**，直接查结构、跑只读 SQL、做字段画像，结果太大时自动落成工作区文件。不需要临时写脚本，密码也不会进对话。

- 连接配置持久化在 profile 用户层（插件页 / 设置页填一次）
- 会话级绑定：一个对话一个库，换会话互不影响，重启后保留（绑定记录 90 天未更新自动清理）
- 只读：SELECT / SHOW / DESC / EXPLAIN / WITH 白名单 + 每条连接 `SET SESSION TRANSACTION READ ONLY` + 危险语句拦截
- 结果自动落文件：超过 5000 行、或显式 `export: true` 时，完整结果写成工作区的 CSV / JSON / JSONL / XLSX，对话里只给前 200 行与文件路径
- 内存保护从“读完再数”改成流式计数：超过 20 万行立刻停止并给出改写建议，不会先把结果全读进内存
- 日期按 MySQL 原样返回 `YYYY-MM-DD HH:mm:ss` 字符串，不做 UTC 转换
- 工具：`mysql_databases`、`mysql_use_database`、`mysql_schema`、`mysql_ddl`、`mysql_profile`、`mysql_search`、`mysql_query`

## 安装

### 方式一：从 npm 安装（推荐）

在 DSH 的 **插件（Plugins）→ 添加插件** 里填：

```
dsh-mysql-plugin@0.3.2
```

或只填 `dsh-mysql-plugin`（取最新版）。安装后新开一个对话，在输入框左侧点 `🗄 选择数据库`；第一次使用先在配置里填账号密码。

从 npm 安装的包，插件页点「刷新」时会检查 npm 上的新版本，有新版会显示「可更新 / 更新到」。

> 0.3.1 起包名从 `@local/dsh-mysql` 改为 `dsh-mysql-plugin`。装过旧包的话，先在插件页移除旧包再装新版，两个包名不要同时启用。

### 方式二：从 GitHub 安装

在 **插件 → 添加插件** 里填 Git 地址：

```
https://github.com/2908910345/dsh-mysql-plugin
```

也可以填 `github:2908910345/dsh-mysql-plugin`，或者固定到标签/提交：`https://github.com/2908910345/dsh-mysql-plugin#v0.3.2`。
安装器会用 `git ls-remote` 检查仓库可达性，然后交给 pnpm 安装，依赖（`mysql2`）会一起装好。

> Git 安装的包 DSH **不会**自动检查新提交；分支/标签 spec 也不能用插件页的「更新」。升级时要先移除再安装，或改用 npm 版本。

### 方式三：本地目录安装（开发用）

**插件 → 添加插件 → 选择本地目录**（指向本目录），或让 agent 用 `plugin_manager` 的 `install_bundle`。

> 本地目录是 `link:` 安装，**不会**自动装依赖。要么先在本目录执行 `npm install`（会生成 `node_modules/mysql2`），要么保证 profile 的 `node_modules` 里已经有 `mysql2`。

## 配置

三种入口，改的是同一份配置：

1. **设置 → 数据库连接**（DSH 0.2.3+）
2. **插件 → MySQL 数据库 → 配置区**（0.2.2 与 0.2.3 都有）
3. 输入框 `🗄` 下拉 → **⚙ 连接设置**

字段：主机、端口、用户名、密码（secret，读取时不回显）、默认数据库（可选）、库白名单（可选，逗号分隔）、单次查询行数上限（0 = 不限制）、查询超时、导出格式（csv / json / jsonl / xlsx）。

两点行为值得注意：

- **「测试连接」用的是表单里当前的值**，不是已保存的配置；改了账号可以直接先测再存。
- 保存会触发插件重新加载。页面在保存后轮询 `/config` 最多 20 秒，确认新配置真的生效才显示「已保存」，不会盲等 2.5 秒。

## 工具

| 工具 | 作用 |
|---|---|
| `mysql_databases` | 列出可用数据库（含表数与体积） |
| `mysql_use_database` | 把当前会话绑定到某个库 |
| `mysql_schema` | 表清单 / 指定表的列、主键、默认值、注释（传 `table` 时只查这一张表） |
| `mysql_ddl` | 指定表的 `SHOW CREATE TABLE`、索引、外键 |
| `mysql_profile` | 单表字段画像：样本行数、空值数/空值率、唯一值数、最小/最大值 |
| `mysql_search` | 按字面量搜索表名、列名、注释（`%`、`_` 不是通配符） |
| `mysql_query` | 执行单条只读 SQL；支持 `maxRows`、`export`、`exportFormat` |

`mysql_query` 的导出参数：

- `export: true`：即使结果很小也写成文件；
- `exportFormat: csv | json | jsonl | xlsx`：临时覆盖配置里的格式；
- 不传时，结果超过 5000 行自动导出，默认格式取配置。

导出文件放在当前会话工作区的 `mysql-exports/` 下，文件名带数据库名与时间戳。XLSX 由内置的零依赖写入器生成（单 sheet、表头行、冻结首行），不依赖 Excel 或第三方库。

## 结果与上限

- 配置里的「行数上限」限制**保留和返回给模型的行数**；`0` 表示不限制，但仍有 20 万行的内存保护。它不会改写 SQL：要减少服务器扫描和数据传输，请在 SQL 里自己写 `LIMIT`。
- 结果行数超过 5000（或 `export: true`）时：完整结果写文件，工具结果只保留前 200 行 + 文件路径 + 格式。
- 流式读取：行数超过 20 万时立刻停止传输并提示改用聚合、`LIMIT` 或更精确的条件，避免先缓冲整份结果导致内存暴涨。
- 日期/时间列以 `dateStrings` 模式读取，返回服务器格式的字符串（例如 `2026-12-10 14:00:00`），不会变成本地时间转 UTC 后的偏移值。
- 错误信息保留驱动错误码（如 `ER_ACCESS_DENIED_ERROR`、`ECONNREFUSED`），并附一句本地排错建议。

## 安全边界

- 单条语句、`multipleStatements: false`。
- 每条新连接设置 `SET SESSION TRANSACTION READ ONLY` 与 `max_execution_time`；连接复用时设置仍然有效。
- 语句首词白名单之外，再拦截 `INTO OUTFILE` / `DUMPFILE`、`LOAD_FILE`、`SLEEP` / `BENCHMARK`、`GET_LOCK`、`FOR UPDATE`、`LOCK IN SHARE MODE`，以及 `WITH … DELETE/UPDATE`。这是防手滑的第二道门，不是 SQL 解析器。
- 系统库（`information_schema` / `mysql` / `performance_schema` / `sys`）不出现在可选列表，也不能加入白名单。
- **绑定是“默认库”，不是安全沙箱**：`mysql_query` / `mysql_schema` 等工具的 `database` 参数可以切到白名单内的另一个库，SQL 里写 `otherdb.table` 也不会被拦。真正的隔离要靠 MySQL 账号权限。
- 建议另配一个只有 SELECT 权限的 MySQL 账号，见 [docs/readonly-user.sql](docs/readonly-user.sql)。默认配置里的 `root` 只适合本机随手试用。
- Web 路由只接受本机所有者连接（0.2.3+ 走 `auth: 'required'` + peer，0.2.2 走页面注入的一次性 token）。

## 版本支持

| DSH 版本 | 状态 |
|---|---|
| 0.2.2-alpha.2 ～ 0.2.2-rc.5 | 支持（设置页不可用，配置走插件页或 🗄 下拉） |
| 0.2.3-alpha.1 ～ 0.2.3-alpha.4 | 支持（含设置页） |

`engines.dsh` 声明为 `>=0.2.2-alpha.2 <0.2.3-0 || >=0.2.3-alpha.1 <0.3.0`（两段并集：npm semver 的预发布规则要求每个小版本的比较器里都带预发布标签，否则 `0.2.3-alpha.x` 会被误判为不满足）。插件运行时只用 Cordis 的 `ctx` 与 `mysql2`，不 import 其它 DSH 包，所以对同大版本的内部重构不敏感；0.2.2 与 0.2.3 的差异（设置槽位、Web 路由鉴权）都在代码里做了兼容分支。

不在范围内（例如 0.2.1 及更早）会被安装器判为 `incompatible-version` 而拒绝；确实要用可以加版本豁免（version exemption），但未做验证。

## 更新记录

- **0.3.2**：修复「测试连接」在 MySQL 8.0 / 5.7 上报 `ER_PARSE_ERROR`（`AS databases` 中的 `DATABASES` 是保留字），连接成功后同时显示服务器版本。
- **0.3.1**：包名从 `@local/dsh-mysql` 改为 `dsh-mysql-plugin`，准备发布到 npm。

## 开发

```bash
npm test        # node:test：工具函数、流式收集、XLSX 写入
```

目录：`index.js` 是 Host 入口（Config、工具、Web 路由、`/db` 命令）；`client.js` 是浏览器半（picker 与设置页）；`lib/` 放可单测的纯逻辑（`util.js`、`query.js`、`bindings.js`、`xlsx.js`）。

## 已知限制

- 绑定记录按会话 ID 存在 `~/.dsh/plugin-data/dsh-mysql/bindings.json`（可用 `stateFile` 改）。fork 出来的新会话不会继承原会话的绑定。
- 结果超过 5000 行时，模型看到的是前 200 行 + 文件路径，不是全量表格（全量在文件里）。
- 只支持本机单连接；没有 TLS、SSH 隧道、socketPath、多连接配置。
- 写操作没有开关：这个构建始终只读。
- `dateStrings` 让 DATE/DATETIME 保持服务器格式，但 `BIT` 列仍是二进制/十六进制表示，`JSON` 列会被解析成对象。
