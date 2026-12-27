-- So that changing an email, or pressing the link twice, never welcomes someone again.
alter table owners add column welcomed_at timestamptz;
