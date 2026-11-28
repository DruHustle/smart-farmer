-- The unmerged viewer candidate used 020; released monitoring/farm tools own
-- 020/021. Replacing these named constraints also supports a disposable database
-- that previously applied that viewer candidate, without rewriting its ledger.
ALTER TABLE memberships DROP CONSTRAINT memberships_role_check;
ALTER TABLE memberships ADD CONSTRAINT memberships_role_check
 CHECK (role IN ('owner','manager','worker','adviser','viewer'));

ALTER TABLE invitations DROP CONSTRAINT invitations_role_check;
ALTER TABLE invitations ADD CONSTRAINT invitations_role_check
 CHECK (role IN ('manager','worker','adviser','viewer'));
