-- 可选：给「MySQL 数据库」插件建一个只读账号（在 MySQL 里用管理员账号执行一次）。
--
-- 插件本身已经是只读模式（语句白名单 + 每条连接 SET SESSION TRANSACTION READ ONLY），
-- 再配一个只读账号属于第二道保险：即使模型写错了 SQL，也改不动数据。
--
-- 把下面的库名和密码换成你自己的，执行后插件配置里改用 dsh_ro / 这个密码。

CREATE USER IF NOT EXISTS 'dsh_ro'@'localhost' IDENTIFIED BY '把这里换成你的密码';

-- 只给 SELECT / SHOW 需要的权限；想限定到单个库，把 *.* 换成 `你的库名`.*。
GRANT SELECT, SHOW VIEW ON *.* TO 'dsh_ro'@'localhost';

-- 让 information_schema 的结构与统计可读（MySQL 默认就对所有账号可读，这一句通常不需要）。
-- GRANT SELECT ON information_schema.* TO 'dsh_ro'@'localhost';

FLUSH PRIVILEGES;

-- 验证：
--   mysql -u dsh_ro -p -e "SHOW DATABASES;"
--   mysql -u dsh_ro -p -e "SELECT COUNT(*) FROM 你的库名.某张表;"
--   mysql -u dsh_ro -p -e "DELETE FROM 你的库名.某张表 LIMIT 1;"   -- 应当报错：command denied
