ALTER TABLE "foods"
  ADD COLUMN "external_id" VARCHAR(64),
  ADD COLUMN "image_url" VARCHAR(500),
  ADD COLUMN "source_url" VARCHAR(500);

CREATE UNIQUE INDEX "foods_external_id_key" ON "foods"("external_id");
