# @local/dsh-mysql

一个 DeepSeek Harness（DSH）插件：让 AI 在**每个对话里绑定一个本地 MySQL 数据库**，直接查结构、跑只读 SQL、拿结果做分析。不需要临时写脚本，密码也不会进对话。

- 连接配置持久化在 profile 用户层（插件页 / 设置页填一次）
- 会话级绑定：一个对话一个库，换会话互不影响，重启后保留
- 只读：SELECT / SHOW / DESC / EXPLAIN / WITH 白名单 + 每条连接 `SET SESSION TRANSACTION READ ONLY`
- 行数不限制（0 = 无限）；超过 5000 行时完整结果落成工作区里的 CSV
- 工具：`mysql_databases`、`mysql_use_database`、`mysql_schema`、`mysql_query`

## 安装

### 方式一：从 GitHub 安装（推荐，装到别的机器）

1. 把本目录推到 GitHub，例如 `https://github.com/2908910345/dsh-mysql-plugin`。
2. 在目标机器打开 DSH 的 **插件（Plugins）→ 添加插件**，安装来源填 Git 地址：

   ```
   https://github.com/2908910345/dsh-mysql-plugin
   ```

   也可以填 `github:2908910345/dsh-mysql-plugin`，或者指定分支/提交：`https://github.com/2908910345/dsh-mysql-plugin#v0.2.0`。
   安装器会用 `git ls-remote` 检查仓库可达性，然后交给 pnpm 安装，依赖（`mysql2`）会一起装好。

3. 装好后新开一个对话，在输入框左侧点 `🗄 选择数据库`；第一次使用先在配置里填账号密码。

### 方式二：本地目录安装（开发用）

**插件 → 添加插件 → 选择本地目录**（指向本目录），或让 agent 用 `plugin_manager` 的 `install_bundle`。

> 本地目录是 `link:` 安装，**不会**自动装依赖。要么先在本目录执行 `npm install`（会生成 `node_modules/mysql2`），要么保证 profile 的 `node_modules` 里已经有 `mysql2`。

## 配置

三种入口，改的是同一份配置：

1. **设置 → 数据库连接**（DSH 0.2.3+）
2. **插件 → MySQL 数据库 → 配置区**（0.2.2 与 0.2.3 都有）
3. 输入框 `🗄` 下拉 → **⚙ 连接设置**

字段：主机、端口、用户名、密码（secret，读取时不回显）、默认数据库（可选）、单次查询行数上限（0 = 不限制）、查询超时。点「测试连接」可以先验证账号，再保存。

## 版本支持

| DSH 版本 | 状态 |
|---|---|
| 0.2.2-alpha.2 ～ 0.2.2-rc.5 | 支持（设置页不可用，配置走插件页或 🗄 下拉） |
| 0.2.3-alpha.1 ～ 0.2.3-alpha.4 | 支持（含设置页） |

`engines.dsh` 声明为 `>=0.2.2-alpha.2 <0.2.3-0 || >=0.2.3-alpha.1 <0.3.0`（两段并集：npm semver 的预发布规则要求每个小版本的比较器里都带预发布标签，否则 `0.2.3-alpha.x` 会被误判为不满足）。插件运行时只用 Cordis 的 `ctx` 与 `mysql2`，不 import 其它 DSH 包，所以对同大版本的内部重构不敏感；0.2.2 与 0.2.3 的差异（设置槽位、Web 路由鉴权）都在代码里做了兼容分支。

不在范围内（例如 0.2.1 及更早）会被安装器判为 `incompatible-version` 而拒绝；确实要用可以加版本豁免（version exemption），但未做验证。

## 安全边界

- 单条语句、`multipleStatements: false`
- 每次查询前 `SET SESSION TRANSACTION READ ONLY`，并设 `max_execution_time`
- 系统库（`information_schema` / `mysql` / `performance_schema` / `sys`）不出现在可选列表
- 建议另配一个只有 SELECT 权限的 MySQL 账号，见 [docs/readonly-user.sql](docs/readonly-user.sql)
- Web 路由只接受本机所有者连接（0.2.3+ 走 `auth: 'required'` + peer，0.2.2 走页面注入的一次性 token）

## 已知限制

- 结果超过 5000 行时，模型看到的是前 200 行 + CSV 路径，不是全量表格（全量在文件里）
- 内存里保留 20 万行的硬保护，超过会报错让模型改用聚合或 LIMIT
- DATE/DATETIME 以 ISO 字符串返回
