-- Optional button colors preserve the default appearance of existing links.
ALTER TABLE profile_links ADD COLUMN color CHAR(7) NULL;
