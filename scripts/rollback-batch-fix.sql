-- scripts/rollback-batch-fix.sql
-- ====================================================================
-- SECTION 1: ROLLBACK BATCH 1 (15 notes -> revert to personal-vault)
-- ====================================================================
BEGIN TRANSACTION;
UPDATE notes SET project_id = 'personal-vault' WHERE id IN (
  "session-1787015269765-168",
  "session-1786895325242-168",
  "session-1786806002862-168",
  "note-1786714983002-b79021c3",
  "note-1786714982997-50351a12",
  "session-1786700410087-168",
  "session-1786429641618-168",
  "session-1786342186597-168",
  "session-1786253010121-168",
  "session-1786154249239-168",
  "session-1786065365262-168",
  "session-1785943274777-168",
  "session-1785835881327-168",
  "session-1785743535331-168",
  "session-1785651935299-168"
);
UPDATE chunks SET project_id = 'personal-vault' WHERE note_id IN (
  "session-1787015269765-168",
  "session-1786895325242-168",
  "session-1786806002862-168",
  "note-1786714983002-b79021c3",
  "note-1786714982997-50351a12",
  "session-1786700410087-168",
  "session-1786429641618-168",
  "session-1786342186597-168",
  "session-1786253010121-168",
  "session-1786154249239-168",
  "session-1786065365262-168",
  "session-1785943274777-168",
  "session-1785835881327-168",
  "session-1785743535331-168",
  "session-1785651935299-168"
);
INSERT INTO audit_log (timestamp, token_id, token_name, action, resource_id, ip, detail)
VALUES (datetime('now'), 'local-agent', 'system-admin', 'rollback_project_fix_batch1', 'batch1-15-notes', '127.0.0.1', "{\"reverted_to\":\"personal-vault\",\"count\":15}");
COMMIT;

-- ====================================================================
-- SECTION 2: ROLLBACK BATCH 2 (13 notes -> revert to personal-vault)
-- ====================================================================
BEGIN TRANSACTION;
UPDATE notes SET project_id = 'personal-vault' WHERE id IN (
  "session-1787015042739-142",
  "session-1786895135539-142",
  "session-1786805796254-142",
  "session-1786700155910-142",
  "session-1786429481258-142",
  "session-1786342020494-142",
  "session-1786252827946-142",
  "session-1786154152164-142",
  "session-1786065166189-142",
  "session-1785942914808-142",
  "session-1785835355615-142",
  "session-1785743245670-142",
  "session-1785651626738-142"
);
UPDATE chunks SET project_id = 'personal-vault' WHERE note_id IN (
  "session-1787015042739-142",
  "session-1786895135539-142",
  "session-1786805796254-142",
  "session-1786700155910-142",
  "session-1786429481258-142",
  "session-1786342020494-142",
  "session-1786252827946-142",
  "session-1786154152164-142",
  "session-1786065166189-142",
  "session-1785942914808-142",
  "session-1785835355615-142",
  "session-1785743245670-142",
  "session-1785651626738-142"
);
INSERT INTO audit_log (timestamp, token_id, token_name, action, resource_id, ip, detail)
VALUES (datetime('now'), 'local-agent', 'system-admin', 'rollback_project_fix_batch2', 'batch2-13-notes', '127.0.0.1', "{\"reverted_to\":\"personal-vault\",\"count\":13}");
COMMIT;
