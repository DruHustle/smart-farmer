# Read-only farm viewer

The `viewer` farm membership grants a small overview of that farm. It does not
grant operational, financial, device, media, Forum, advisor or integration access.
The same signed-in account can have different roles on different farms.

## API contract

`GET /v1/farms` includes the farm with `role: "viewer"`. Compatible clients select
the dedicated overview and pause operational downloads and queued writes for that
farm. Account preferences, session management, sign-out and accepting an invitation
remain account actions.

`GET /v1/farms/:farmId/viewer-overview` requires a current `viewer` membership in
that exact farm. An anonymous request receives 401; another farm or another role
receives 404. Authorization and projected data use one database statement.

| Property | Selected fields | Limit |
| --- | --- | --- |
| `projects` | `id, name, enterprise_type, status` | 50 |
| `tasks` | `id, title, status, due_at` | 50 |
| `stock` | `id, name, quantity, unit` | 50 |
| `incidents` | `id, title, severity, status, created_at` | 50 |

`quantity` is a decimal string. Empty sections return arrays. The response omits
notes, detailed instructions, assignees, membership lists, costs, prices, account
records, private media, camera grants, telemetry, forecast and alert data, support
contacts, trial evidence, growing-system logs and basic-phone links.

An owner or manager can invite a viewer. Only an owner can change an existing
member's role or revoke membership; the last-owner guard still applies. A live
session does not retain its previous farm role after a change. Operational routes
reject viewers even when called directly. Notification delivery rechecks the
current role, and a queued private-media upload rechecks membership under the same
farm lock used for role changes before storing any bytes. A previous camera grant
does not override viewer membership.

## Migration and deployment

Apply `022_read_only_farm_viewer.sql` before the viewer-aware API. Released
`020_monitoring.sql` and `021_farm_tools.sql` remain unchanged. The old unmerged
viewer branch called its migration `020_read_only_farm_viewer.sql`; 022 also works
on a disposable database that already applied that candidate. It replaces the
named role constraints without rewriting historical migration ledger entries or
changing farm records. API readiness requires both the membership and invitation
constraints to permit the viewer role.

The migration creates no viewer memberships or invitations. Existing owners,
managers, workers and advisers retain their roles and access. Use compatible
clients before granting viewer membership; an older client may show unavailable
operational pages instead of the overview.

### Rollback to an API that predates viewer support

The earlier API treats an unspecified membership role as ordinary operational
membership. It is unsafe to start that API while a viewer membership exists, or
while an outstanding viewer invitation can create one. An additive schema change
does not make that application rollback safe by itself.

After stopping the candidate API and worker, require both counts below to be zero
before starting an earlier API image:

```sql
SELECT
  (SELECT count(*) FROM memberships WHERE role = 'viewer') AS viewer_memberships,
  (SELECT count(*) FROM invitations
   WHERE role = 'viewer' AND accepted_at IS NULL
     AND expires_at > clock_timestamp()) AS active_viewer_invitations;
```

Invitation revocation deletes the row. Accepted or expired invitations cannot be
accepted again through the existing endpoint. If either count is nonzero, keep
the database and candidate image intact and repair the viewer-aware release, or
use a separately verified viewer-aware rollback image. Do not delete memberships,
rewrite invitations or restore an old database merely to make this guard pass.

## Verification

`test/api.test.ts` covers invitations, the exact overview projection, cross-farm
denial, adviser access, active role changes and revocation.
`test/viewer-integration.test.ts` uses isolated PostgreSQL for migration/readiness
compatibility, new monitoring and farm-tool route denial, preserved personal farm
selection, and a real row-lock race that rejects a downgraded media uploader
without writing an object. Notification delivery tests cover cancellation after
a viewer downgrade, including a prior unknown delivery outcome.
