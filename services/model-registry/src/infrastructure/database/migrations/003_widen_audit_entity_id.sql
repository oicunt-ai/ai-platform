-- OICUNT AI Platform: Model Registry Schema
-- Version: 003_widen_audit_entity_id
--
-- Audit entity IDs for child entities are composed as
-- '<canonicalModelId>:<childId>'. With the maximum canonical model ID (64
-- characters) and a UUID child ID (36 characters) these keys reach 101
-- characters, exceeding the original VARCHAR(64) column. The insert then
-- failed with a string-too-long error and, because audit appends ran after
-- the aggregate save committed, the mutation survived without its audit
-- record.
--
-- Widening a VARCHAR is backward compatible: existing values are preserved
-- verbatim, no rows are rewritten, and the change is a no-op when re-run.

ALTER TABLE model_registry.audit_events
    ALTER COLUMN entity_id TYPE VARCHAR(192);
