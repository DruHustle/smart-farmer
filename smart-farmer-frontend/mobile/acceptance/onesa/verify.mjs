// Read only the mapping and membership identifiers. Never read tokens or
// account credentials from the database into device qualification artifacts.
import {createRequire} from 'node:module';
import {readFileSync} from 'node:fs';
import assert from 'node:assert/strict';
const require = createRequire(new URL('../../../../smart-farmer-backend/package.json',import.meta.url));
const {Client} = require('pg');
const [role, readyPath, mode] = process.argv.slice(2);
assert.ok(['admin','member'].includes(role));
assert.ok(mode === undefined || mode === '--presence');
const presence = mode === '--presence';
let database;
try {
  const fixture = JSON.parse(readFileSync(readyPath,'utf8'));
  const subject = fixture[role === 'member' ? 'MEMBER_SUBJECT' : 'ADMIN_SUBJECT'];
  assert.ok(typeof subject === 'string' && typeof fixture.ISSUER === 'string', 'Missing expected Portal identity');
  const url = new URL(process.env.DATABASE_URL);
  if (presence) assert.ok(['postgres:', 'postgresql:'].includes(url.protocol)
    && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
    && /^\/[A-Za-z0-9_]+_test$/.test(url.pathname) && !url.search && !url.hash);
  url.pathname = '/farmer_device_test';
  database = new Client({connectionString:url.href,
    ...(presence ? {connectionTimeoutMillis:3000, statement_timeout:3000, query_timeout:4000} : {})});
  await database.connect();
  const {rows} = await database.query(
    `SELECT u.id, m.role FROM users u JOIN memberships m ON m.user_id=u.id
      WHERE u.onesa_issuer=$1 AND u.onesa_subject=$2 AND m.farm_id=$3 AND m.role=$4`,
    [fixture.ISSUER, subject, fixture.FARM_ID, role === 'member' ? 'worker' : 'adviser']);
  if (presence) process.stdout.write('ONESA_DEVICE_MEMBERSHIP expected ' + (rows.length === 1) + '\n');
  else {
    assert.equal(rows.length,1,'Expected precisely one approved identity with this farm role');
    process.stdout.write(rows[0].id);
  }
} catch (error) {
  if (!presence) throw error;
  process.stdout.write('ONESA_DEVICE_MEMBERSHIP probe-unavailable\n');
} finally { await database?.end(); }
