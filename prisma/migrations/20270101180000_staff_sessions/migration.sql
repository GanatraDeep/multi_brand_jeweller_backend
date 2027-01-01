-- Counts up when the password changes, which signs the user out everywhere.
ALTER TABLE "User" ADD COLUMN "tokenVersion" INTEGER NOT NULL DEFAULT 0;
