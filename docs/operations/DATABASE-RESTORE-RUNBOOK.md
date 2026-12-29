# Database backup and restore

**Applies to:** the production PostgreSQL database on Neon ([provider record](../postgres-provider-migration.md)).
**Authority:** taking a backup from production, restoring and switching the database are Founder-reserved ([succession procedure](./SUCCESSION-AND-CONTINUITY.md), section 4). An agent prepares and checks; it runs these steps only against a throwaway database.
**Status:** PARTIALLY VERIFIED. The steps were rehearsed on 2026-12-29 on private PostgreSQL 16 servers with the full application schema. On PostgreSQL 18, which Neon runs, CI repeats them with a small database. No production backup was taken or restored.

## What can be recovered today

Neon's [Free plan](https://neon.com/docs/introduction/free-plan) (read 2026-12-29) keeps up to 6 hours of history to restore from, or 1 GB of changes if that is reached first. It holds one manual snapshot and has no scheduled backups. A loss that is noticed after 6 hours can only be recovered from that snapshot or from a backup kept elsewhere, and this repository schedules neither.

## Take a backup

1. In Neon, create a branch of the production branch and use its **direct** connection string, not the pooled one. Nothing writes to the branch, so the backup and its fingerprint describe the same moment, and the backup puts no load on production.
2. Use `pg_dump` of the same major version as the server, or newer. Keep the connection string in `DATABASE_URL`, out of the command history.

   ```bash
   pg_dump -Fc -d "$DATABASE_URL" -f glorifier.dump
   pg_dumpall -d "$DATABASE_URL" --roles-only --no-role-passwords > roles.sql
   node scripts/database-restore-check.mjs fingerprint > before.json
   ```

3. Delete the branch.
4. Keep the three files together, encrypted, outside Neon. The dump holds personal and payment records: never commit it, and never upload it as a workflow artifact, because this repository is public.

Each backup sends the whole database over the network and counts toward the plan's 5 GB of monthly transfer. Neon stops the database when that is used up, so do not schedule backups before checking the size.

## Restore

Restore into a new, empty database. Never restore over the running one.

1. **Roles first.** Roles are not part of a dump. Without them every table and row comes back, so the restore looks complete, but the row-level security policies and grants that name them are missing, and `read_digital_me_dispatcher_grant` can be called by everyone. This keeps the application's roles, with any login that belongs to one of them, and leaves out the words that only a superuser may use. On Neon nobody is one, and the file as dumped would leave every role without its login.

   ```bash
   grep -E '^(CREATE ROLE|ALTER ROLE|GRANT) .*(glorifier_|digital_me_)' roles.sql \
     | sed -E 's/ (NOSUPERUSER|NOREPLICATION|NOBYPASSRLS)//g; s/ GRANTED BY [^;]+//' > application-roles.sql
   psql "$RESTORED_URL" -v ON_ERROR_STOP=1 -f application-roles.sql
   ```

2. **All or nothing.** Without `--single-transaction`, a restore that is cut off leaves some of the tables.

   ```bash
   pg_restore --exit-on-error --single-transaction --no-owner -d "$RESTORED_URL" glorifier.dump
   ```

3. **Check it.** Continue only when this reports no difference.

   ```bash
   DATABASE_URL="$RESTORED_URL" node scripts/database-restore-check.mjs fingerprint > after.json
   node scripts/database-restore-check.mjs compare before.json after.json
   ```

4. **Hold old work, before any server or Worker connects.** A backup remembers work as it stood at the time. Without the hold, a queued mission runs again, and a one-time permission that was used after the backup counts as unused.

   ```bash
   psql "$RESTORED_URL" -v ON_ERROR_STOP=1 -f docs/operations/database-restore-hold.sql
   ```

   The daemon may still repeat a held mission whose steps all only read GitHub, at most once. Everything else waits for a person.

   A Neon point-in-time restore or snapshot brings its roles and policies along, so steps 1 to 3 fall away. The hold does not.
5. **Set the passwords** of the restored roles in the provider's console, and update the stored connection secrets.
6. **Start one server with the daemon off** (`GLORIFIER_DAEMON_ENABLED=false`) and check `/api/health/ready`.
7. **Reconcile the gap.** Everything between the backup and the loss is missing from the database, but not from the outside world. Compare these for that period before anyone retries, pays or refunds:

   | Outside record | What to compare |
   | --- | --- |
   | PayPal transactions | `revenue_ledger`, `payout_requests` and customer credits |
   | GLR payments on the chain | redeemed payment intents |
   | GitHub pull requests by Digital Me | missions in `reconciliation-required` |

8. **Switch over.** Point the application and Hyperdrive at the restored database, turn the daemon on, and issue new Digital Me permissions where they are still wanted. Keep the old database until the reconciliation is finished.

## What the rehearsal showed

| Case | Result |
| --- | --- |
| Roles created first, by an owner that is no superuser | 149 tables restored, no difference in 2,505 compared entries |
| The same with the role file as dumped | PostgreSQL refuses part of it, and three roles have no login; the check names them |
| Roles missing | `pg_restore` ends with 1 and 10 errors; all rows present; 7 policies and every role's grants missing |
| Cut off, with `--single-transaction` | no tables left behind |
| Cut off, without it | 124 of 149 tables left behind |
| Backup during 3,000 write transactions | three backups, each consistent |
| Server started on the restored copy with the hold | ready; all 20 open missions wait for reconciliation; ledger and payout unchanged |

`src/lib/database-restore.postgres.integration.test.ts` repeats the comparison, the `pg_dump` round trip and the hold in CI.
