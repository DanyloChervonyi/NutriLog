-- Existing Google identities were created only after Google returned a
-- verified email. Legacy email-less accounts are operator-managed debug
-- accounts; all other legacy local accounts must verify ownership.
ALTER TABLE "users" ADD COLUMN "email_verified_at" TIMESTAMPTZ(3);

UPDATE "users"
SET "email_verified_at" = COALESCE("updated_at", "created_at", CURRENT_TIMESTAMP)
WHERE "google_id" IS NOT NULL OR "email" IS NULL;

-- Preserve account data, but require legacy local accounts to verify again.
UPDATE "auth_sessions"
SET "revoked_at" = CURRENT_TIMESTAMP
WHERE "revoked_at" IS NULL
  AND "user_id" IN (
    SELECT "id" FROM "users" WHERE "email_verified_at" IS NULL
  );

-- A pending OAuth ticket must not outlive the ownership migration.
DELETE FROM "oauth_login_tickets";

CREATE TABLE "email_verification_tokens" (
    "id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "token_hash" CHAR(64) NOT NULL,
    "expires_at" TIMESTAMPTZ(3) NOT NULL,
    "used_at" TIMESTAMPTZ(3),
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "email_verification_tokens_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "email_verification_tokens_token_hash_key"
  ON "email_verification_tokens"("token_hash");
CREATE INDEX "email_verification_tokens_user_id_expires_at_idx"
  ON "email_verification_tokens"("user_id", "expires_at");

ALTER TABLE "email_verification_tokens"
  ADD CONSTRAINT "email_verification_tokens_user_id_fkey"
  FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
