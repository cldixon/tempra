-- One mode (TEMPRA-244; tempra-dev: decisions/self-hosted-instances, service/instances): every
-- deployment is one owner's instance.

-- The instance's own settings, one row (id 1): who claimed it with the setup code (users.id, NULL
-- until claimed) and @tempra's daily cap for the whole instance in US dollars (NULL: the default,
-- managed/agent.ts). The row may exist before the claim when the cap is set first.
CREATE TABLE instance (
  id              INTEGER PRIMARY KEY CHECK (id = 1),
  owner           TEXT REFERENCES users(id),
  claimed         TEXT,
  agent_daily_usd INTEGER
);

-- Whether an invited person may create libraries of their own; the owner always may. Off by
-- default; the owner turns it on per person.
ALTER TABLE users ADD COLUMN may_create_libraries INTEGER NOT NULL DEFAULT 0;

-- A deployment from before the instance keeps what its people had: anyone who already owns a
-- library may go on creating them. A fresh instance has no users, so this changes nothing there.
UPDATE users SET may_create_libraries = 1 WHERE id IN (SELECT owner FROM libraries);

-- @tempra's cap is the instance's, so its spend is summed by day across the people it acted for.
CREATE INDEX IF NOT EXISTS agent_usage_day ON agent_usage (day);
