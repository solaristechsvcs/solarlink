-- Apply after migrations 001 and 002, before enabling Solaris ID.
ALTER TABLE users
  MODIFY discord_id VARCHAR(32) NULL,
  MODIFY discord_username VARCHAR(100) NULL;

CREATE TABLE IF NOT EXISTS solaris_id_accounts (
  issuer VARCHAR(255) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  subject VARCHAR(255) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  user_id BIGINT UNSIGNED NOT NULL,
  PRIMARY KEY (issuer, subject),
  UNIQUE KEY solaris_id_user (user_id),
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
) ENGINE=InnoDB;
