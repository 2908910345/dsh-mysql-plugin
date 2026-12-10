# MySQL 数据库

把本地 MySQL 数据库接进对话：每个会话绑定一个库，AI 直接查结构、看建表语句、做字段画像、跑只读 SQL，结果太大时自动落成工作区文件。不需要临时写脚本，也不需要把密码写进提示词。

## 怎么用

1. 打开配置：左侧栏最下方 **设置（齿轮）→ 数据库连接**，填主机、端口、用户名、密码，点「测试连接」确认能连上，再点「保存」。
   （同一份表单另外两个入口：插件页里 **MySQL 数据库** 这一行的配置区；输入框左侧 `🗄` 下拉里的「⚙ 连接设置」。）
2. 新开一个对话，点输入框左边的 **🗄 选择数据库**（新对话标题行右侧也有同一个入口），选中要分析的库。
3. 直接提问，例如「这个库有几张表」「订单表最近 7 天每天多少单」「帮我看看哪些表没有索引」。AI 会先看结构再写 SQL。
4. 每个会话各自记着自己的库：换库再点一次下拉，或输入 `/db <另一个库名>`；`/db off` 解绑；`/db` 查看当前绑定。

登录后的会话里也可以用自然语言说「分析一下 xxx 库」，AI 会调用 `mysql_use_database` 完成同样的绑定。

## 提供给模型的工具

| 工具 | 作用 |
|---|---|
| `mysql_databases` | 列出可用数据库（含表数与体积估算） |
| `mysql_use_database` | 把当前会话绑定到某个库 |
| `mysql_schema` | 表清单 / 指定表的列、主键、默认值、注释 |
| `mysql_ddl` | 指定表的 `SHOW CREATE TABLE`、索引、外键 |
| `mysql_profile` | 单表字段画像：空值数/空值率、唯一值数、最小/最大值（默认抽样 5000 行，可设 0 看全表） |
| `mysql_search` | 按表名、列名、注释搜索 |
| `mysql_query` | 执行单条只读 SQL（SELECT / SHOW / DESC / EXPLAIN / WITH） |

`mysql_query` 的结果超过 5000 行、或传 `export: true` 时，会把完整结果写到当前工作区的 `mysql-exports/` 下，格式可选 CSV / JSON / JSONL / XLSX；对话里只显示前 200 行和文件路径。

## 版本支持

| DSH 版本 | 状态 |
|---|---|
| 0.2.2-alpha.2 ～ 0.2.2-rc.5 | 支持。设置页不可用，配置走「插件 → MySQL 数据库」或输入框 `🗄 → ⚙ 连接设置` |
| 0.2.3-alpha.1 ～ 0.2.3-alpha.4 | 支持。额外提供「设置 → 数据库连接」页 |

`engines.dsh` 为 `>=0.2.2-alpha.2 <0.2.3-0 || >=0.2.3-alpha.1 <0.3.0`。运行时只用 Cordis 的 `ctx` 和 `mysql2`，不 import 其它 DSH 包；两个版本之间的差异（设置槽位、Web 路由鉴权）都有兼容分支。

## 边界

- **只读**：语句白名单 + 每条连接 `SET SESSION TRANSACTION READ ONLY`，并拦截 `INTO OUTFILE` / `LOAD_FILE` / `SLEEP` / `BENCHMARK` / `FOR UPDATE` 这类语句；不接受写语句。建议再配一个只有 SELECT 权限的 MySQL 账号（见 `docs/readonly-user.sql`）。
- **单条语句**：`multipleStatements` 关闭，一次调用一条 SQL。
- **行数**：配置里的「单次查询行数上限」填 **0 表示不限制**（仍有 20 万行内存保护）。它只限制插件保留/返回的行，不会改写 SQL；要少传数据请在 SQL 里写 `LIMIT`。结果超过 5000 行时，完整数据写成工作区文件，对话里显示前 200 行和路径，避免把上下文塞满；内存保护用流式计数，超限立刻停止而不是先读完再报错。
- **超时**：默认 15 秒（`SET SESSION max_execution_time` + 驱动超时），可在设置页改；连接超时为 5 秒，MySQL 没启动时不会卡很久。
- **时间**：DATE/DATETIME 以服务器格式字符串返回（`YYYY-MM-DD HH:mm:ss`），不做 UTC 转换。
- **绑定范围**：工具上的 `database` 参数可以切到白名单内的另一个库，SQL 里写 `otherdb.table` 也不会被拦；会话绑定只是“默认库”，真正的隔离靠 MySQL 账号权限。
- **按会话隔离**：绑定记录按会话 ID 存在本机 `~/.dsh/plugin-data/dsh-mysql/bindings.json`，两个对话不会互相影响；重启后仍然有效，90 天未更新自动清理。fork 出的新会话不继承绑定。
- **系统库不暴露**：`information_schema`、`performance_schema`、`mysql`、`sys` 不出现在可选列表里，也不能加入白名单（内部查询仍会用到 `information_schema`）。
