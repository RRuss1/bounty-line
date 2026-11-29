-- The guild blacklist (spec 5.13): same-faction players guildies are warned about in game.
-- Anyone adds; whoever added a name, an officer or an admin removes it. Additive only.

CREATE TABLE blacklist (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id  TEXT NOT NULL,
  name       TEXT NOT NULL,          -- as typed ("First Surname")
  name_key   TEXT NOT NULL,          -- lowercase, single spaces: how names are matched
  reason     TEXT,                   -- shown on Discord only, never in game
  added_by   TEXT,                   -- Discord user id; NULL after /bl forget-me
  created_at INTEGER,
  UNIQUE (tenant_id, name_key)
);
