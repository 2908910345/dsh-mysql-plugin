-- 可选：给「MySQL 数据库」插件建一个只读账号（在 MySQL 里用管理员账号执行一次）。
--
-- 插件本身已经是只读模式（语句白名单 + 每条连接 SET SESSION TRANSACTION READ ONLY
-- + 危险语句拦截），再配一个只读账号属于第二道保险：即使模型写错了 SQL，也改不动数据。
--
-- 把下面的库名和密码换成你自己的，执行后插件配置里改用 dsh_ro / 这个密码。
-- 主机名用 127.0.0.1：插件默认也连 127.0.0.1（走 TCP）。若你改成 localhost，
-- 需要 MySQL 能把它解析回本机账号。

CREATE USER IF NOT EXISTS 'dsh_ro'@'127.0.0.1' IDENTIFIED BY '把这里换成你的密码';

-- 只给 SELECT / SHOW VIEW 权限，并限定到要分析的库。
-- 插件里的“绑定”只是默认库，SQL 里仍可以写 otherdb.table，所以按库逐个授权
-- 才是真正的隔离；需要分析多个库就为每个库执行一次 GRANT。
GRANT SELECT, SHOW VIEW ON `你的库名`.* TO 'dsh_ro'@'127.0.0.1';
-- GRANT SELECT, SHOW VIEW ON `另一个库`.* TO 'dsh_ro'@'127.0.0.1';

-- information_schema 的结构与统计对所有账号默认可读，这一句通常不需要。
-- GRANT SELECT ON information_schema.* TO 'dsh_ro'@'127.0.0.1';

FLUSH PRIVILEGES;

-- 验证（能连上、能看结构、写操作被拒）：
--   mysql -u dsh_ro -p -e "SHOW DATABASES;"
--   mysql -u dsh_ro -p -e "SELECT COUNT(*) FROM 你的库名.某张表;"
--   mysql -u dsh_ro -p -e "DELETE FROM 你的库名.某张表 LIMIT 1;"   -- 应当报错：command denied
