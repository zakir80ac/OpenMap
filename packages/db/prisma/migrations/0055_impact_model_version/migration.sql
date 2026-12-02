-- REQ-BSM-004 (ADR-082) — the prediction model a validation measured. A validation made by an older model is measured
-- again by the sweep, so the accuracy shown is always the accuracy of the model people now rely on.
ALTER TABLE "impact_validations" ADD COLUMN "modelVersion" INTEGER NOT NULL DEFAULT 1;
