-- 旧授权一律保留查询，只有原读写授权继承新增、修改。删除必须由管理员明确开启。
ALTER TABLE grants ADD COLUMN can_read INTEGER NOT NULL DEFAULT 1 CHECK (can_read IN (0, 1));
ALTER TABLE grants ADD COLUMN can_create INTEGER NOT NULL DEFAULT 0 CHECK (can_create IN (0, 1));
ALTER TABLE grants ADD COLUMN can_update INTEGER NOT NULL DEFAULT 0 CHECK (can_update IN (0, 1));
ALTER TABLE grants ADD COLUMN can_delete INTEGER NOT NULL DEFAULT 0 CHECK (can_delete IN (0, 1));

UPDATE grants SET can_create = 1, can_update = 1 WHERE can_write = 1;
