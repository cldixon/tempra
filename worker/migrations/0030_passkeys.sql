-- Passkeys (TEMPRA-327; tempra-dev: decisions/passkeys-for-invited-people, service/accounts): on an
-- instance whose Access policy lets only the owner through, everyone else signs in with a link the
-- owner shares and then with a passkey.

-- One row per passkey: its credential id (base64url), whose it is, its COSE public key (base64url),
-- the signature counter the authenticator last reported, its transports (JSON), a name for the
-- Account page, and when it was added and last used.
CREATE TABLE passkeys (
  id         TEXT PRIMARY KEY,
  user       TEXT NOT NULL REFERENCES users(id),
  public_key TEXT NOT NULL,
  counter    INTEGER NOT NULL DEFAULT 0,
  transports TEXT,
  name       TEXT,
  created    TEXT NOT NULL,
  last_used  TEXT
);
CREATE INDEX IF NOT EXISTS passkeys_user ON passkeys (user);

-- Challenges handed to a browser, single use and short-lived: `purpose` is "sign-in" (no account
-- yet, so `user` is NULL) or "add" (the signed-in account adding a passkey).
CREATE TABLE passkey_challenges (
  challenge TEXT PRIMARY KEY,
  purpose   TEXT NOT NULL,
  user      TEXT,
  expires   TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS passkey_challenges_expires ON passkey_challenges (expires);
