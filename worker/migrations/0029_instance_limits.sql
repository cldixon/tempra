-- The owner's limits (tempra-dev: service/limits): libraries and active tokens per person, and
-- storage per library in MB, set on the Instance page. Each is NULL for the default (limits.ts;
-- storage from LIBRARY_STORAGE_MB), 0 for no limit, or the limit. They apply to everyone on the
-- instance, the owner included.
ALTER TABLE instance ADD COLUMN library_limit INTEGER;
ALTER TABLE instance ADD COLUMN token_limit INTEGER;
ALTER TABLE instance ADD COLUMN storage_limit_mb INTEGER;
