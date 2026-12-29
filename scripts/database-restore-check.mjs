// Compares a PostgreSQL database with a copy restored from its backup. Read-only.
//
//   DATABASE_URL=... node scripts/database-restore-check.mjs fingerprint > before.json
//   node scripts/database-restore-check.mjs compare before.json after.json
//
// A fingerprint lists every table, column, constraint, index, policy, trigger, function, view,
// sequence, grant and role that acts on them, with the number of rows and one checksum per table.
// It holds no stored values. `compare` prints each difference and ends with 1 when there is one.
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import pg from 'pg';

const OWN = `n.nspname !~ '^pg_' AND n.nspname <> 'information_schema'`;
const notFromExtension = (catalog, oid) =>
  `NOT EXISTS (SELECT 1 FROM pg_depend e WHERE e.classid = '${catalog}'::regclass AND e.objid = ${oid} AND e.deptype = 'e')`;
// Owners keep every right on what they own, and a restore may use another owner, so only the
// rights of others are listed. By default others have rights on functions, and none on tables.
const grants = (kind, name) => `
  SELECT 'grant ${kind} ' || ${name} || ' to ' || coalesce(r.rolname, 'PUBLIC'),
    string_agg(a.privilege_type || CASE WHEN a.is_grantable THEN ' WITH GRANT OPTION' ELSE '' END, ', ' ORDER BY a.privilege_type)`;

// The roles that a grant or policy of this database names, and all that act through them. A member
// that may only administer a role, like the one that created it, gets none of its rights.
const ACTING_ROLES = `
  WITH RECURSIVE acting AS (
    SELECT s.refobjid AS id FROM pg_shdepend s
      WHERE s.dbid = (SELECT oid FROM pg_database WHERE datname = current_database())
        AND s.refclassid = 'pg_authid'::regclass AND s.deptype IN ('a', 'r')
    UNION
    SELECT m.member FROM pg_auth_members m JOIN acting ON acting.id = m.roleid WHERE m.inherit_option OR m.set_option
  )
  SELECT 'role ' || r.rolname, concat_ws(', ', CASE WHEN r.rolcanlogin THEN 'login' ELSE 'no login' END,
      CASE WHEN r.rolsuper THEN 'superuser' END, CASE WHEN r.rolbypassrls THEN 'bypasses row security' END,
      (SELECT 'in ' || string_agg(DISTINCT g.rolname || CASE WHEN m.inherit_option THEN '' ELSE ' by SET ROLE' END, ' and ')
        FROM pg_auth_members m JOIN pg_roles g ON g.oid = m.roleid WHERE m.member = r.oid AND (m.inherit_option OR m.set_option)))
    FROM pg_roles r JOIN acting ON acting.id = r.oid`;

const OBJECTS = `
  SELECT 'extension ' || extname AS name, extversion AS value FROM pg_extension
  UNION ALL
  SELECT 'schema ' || n.nspname, 'present' FROM pg_namespace n WHERE ${OWN}
  UNION ALL
  SELECT 'table ' || n.nspname || '.' || c.relname,
    CASE WHEN c.relrowsecurity THEN 'row security on' ELSE 'row security off' END || CASE WHEN c.relforcerowsecurity THEN ', forced' ELSE '' END
    FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE c.relkind IN ('r', 'p') AND ${OWN} AND ${notFromExtension('pg_class', 'c.oid')}
  UNION ALL
  SELECT 'column ' || n.nspname || '.' || c.relname || '.' || a.attname,
    concat_ws(' ', format_type(a.atttypid, a.atttypmod), CASE WHEN a.attnotnull THEN 'not null' END,
      nullif(a.attidentity, ''), nullif(a.attgenerated, ''), 'default ' || pg_get_expr(d.adbin, d.adrelid))
    FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid JOIN pg_namespace n ON n.oid = c.relnamespace
    LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
    WHERE a.attnum > 0 AND NOT a.attisdropped AND c.relkind IN ('r', 'p') AND ${OWN} AND ${notFromExtension('pg_class', 'c.oid')}
  UNION ALL
  SELECT 'constraint ' || n.nspname || '.' || c.relname || '.' || o.conname,
    pg_get_constraintdef(o.oid) || CASE WHEN o.convalidated THEN '' ELSE ' (not validated)' END
    FROM pg_constraint o JOIN pg_class c ON c.oid = o.conrelid JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE o.contype <> 'n' AND ${OWN}
  UNION ALL
  SELECT 'index ' || n.nspname || '.' || c.relname || '.' || i.relname,
    pg_get_indexdef(x.indexrelid) || CASE WHEN x.indisvalid THEN '' ELSE ' (invalid)' END
    FROM pg_index x JOIN pg_class i ON i.oid = x.indexrelid JOIN pg_class c ON c.oid = x.indrelid JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE ${OWN}
  UNION ALL
  SELECT 'policy ' || schemaname || '.' || tablename || '.' || policyname,
    concat_ws(' ', permissive, cmd, 'to', array_to_string(roles, ', '), 'using (' || qual || ')', 'check (' || with_check || ')')
    FROM pg_policies
  UNION ALL
  SELECT 'trigger ' || n.nspname || '.' || c.relname || '.' || t.tgname, pg_get_triggerdef(t.oid) || ' ' || t.tgenabled::text
    FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE NOT t.tgisinternal AND ${OWN}
  UNION ALL
  SELECT 'function ' || p.oid::regprocedure::text, md5(pg_get_functiondef(p.oid))
    FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE p.prokind IN ('f', 'p') AND ${OWN} AND ${notFromExtension('pg_proc', 'p.oid')}
  UNION ALL
  SELECT 'view ' || n.nspname || '.' || c.relname, md5(pg_get_viewdef(c.oid) || coalesce(array_to_string(c.reloptions, ','), ''))
    FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE c.relkind IN ('v', 'm') AND ${OWN} AND ${notFromExtension('pg_class', 'c.oid')}
  UNION ALL (${grants('table', `n.nspname || '.' || c.relname`)}
    FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace CROSS JOIN LATERAL aclexplode(coalesce(c.relacl, acldefault('r', c.relowner))) a LEFT JOIN pg_roles r ON r.oid = a.grantee
    WHERE c.relkind IN ('r', 'p', 'v', 'm', 'S') AND a.grantee <> c.relowner AND ${OWN} AND ${notFromExtension('pg_class', 'c.oid')}
    GROUP BY n.nspname, c.relname, r.rolname)
  UNION ALL (${grants('column', `n.nspname || '.' || c.relname || '.' || t.attname`)}
    FROM pg_attribute t JOIN pg_class c ON c.oid = t.attrelid JOIN pg_namespace n ON n.oid = c.relnamespace
    CROSS JOIN LATERAL aclexplode(coalesce(t.attacl, acldefault('c', c.relowner))) a LEFT JOIN pg_roles r ON r.oid = a.grantee
    WHERE a.grantee <> c.relowner AND NOT t.attisdropped AND ${OWN}
    GROUP BY n.nspname, c.relname, t.attname, r.rolname)
  UNION ALL (${grants('function', 'p.oid::regprocedure::text')}
    FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
    CROSS JOIN LATERAL aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a LEFT JOIN pg_roles r ON r.oid = a.grantee
    WHERE p.prokind IN ('f', 'p') AND a.grantee <> p.proowner AND ${OWN} AND ${notFromExtension('pg_proc', 'p.oid')}
    GROUP BY p.oid, r.rolname)
  UNION ALL (${grants('schema', 'n.nspname')}
    FROM pg_namespace n CROSS JOIN LATERAL aclexplode(coalesce(n.nspacl, acldefault('n', n.nspowner))) a LEFT JOIN pg_roles r ON r.oid = a.grantee
    WHERE a.grantee <> n.nspowner AND ${OWN}
    GROUP BY n.nspname, r.rolname)
  UNION ALL (${ACTING_ROLES})`;

const byName = (a, b) => (a < b ? -1 : Number(a > b));

export async function fingerprint(client) {
  // One snapshot, so that a table read last belongs with the table read first. With row security
  // off, PostgreSQL refuses to read a table whose policies would hide rows from this role.
  await client.query(`BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY;
    SET LOCAL row_security = off; SET LOCAL search_path = pg_catalog; SET LOCAL TimeZone = 'UTC'; SET LOCAL DateStyle = 'ISO';
    SET LOCAL IntervalStyle = 'postgres'; SET LOCAL bytea_output = 'hex'; SET LOCAL extra_float_digits = 1`);
  try {
    const found = Object.fromEntries((await client.query(OBJECTS)).rows.map(row => [row.name, row.value]));
    const relations = (await client.query(`
      SELECT c.relkind AS kind, n.nspname || '.' || c.relname AS name, format('%I.%I', n.nspname, c.relname) AS quoted
      FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE c.relkind IN ('r', 'S') AND ${OWN} AND ${notFromExtension('pg_class', 'c.oid')}`)).rows;
    for (const { kind, name, quoted } of relations) {
      if (kind === 'S') {
        const { last_value: last, is_called: called } = (await client.query(`SELECT last_value, is_called FROM ${quoted}`)).rows[0];
        found['sequence ' + name] = `${last}${called ? '' : ' (not used yet)'}`;
        continue;
      }
      // A sum does not depend on the order in which the rows are read.
      const { rows, content } = (await client.query(
        `SELECT count(*) AS rows, coalesce(sum(('x' || left(md5(t::text), 16))::bit(64)::bigint::numeric), 0) AS content FROM ONLY ${quoted} AS t`)).rows[0];
      found['rows ' + name] = rows;
      found['content ' + name] = content;
    }
    return Object.fromEntries(Object.entries(found).sort(([a], [b]) => byName(a, b)));
  } finally {
    await client.query('ROLLBACK').catch(() => undefined);
  }
}

export function differences(before, after) {
  return [...new Set([...Object.keys(before), ...Object.keys(after)])].sort(byName).flatMap(name =>
    !(name in after) ? [`missing: ${name}`]
      : !(name in before) ? [`added: ${name}`]
        : before[name] !== after[name] ? [`changed: ${name}: ${before[name]} -> ${after[name]}`] : []);
}

async function main([command, ...paths]) {
  if (command === 'fingerprint' && paths.length === 0 && process.env.DATABASE_URL) {
    const client = new pg.Client({ connectionString: process.env.DATABASE_URL, application_name: 'glorifier-restore-check' });
    client.on('error', () => undefined); // a query in progress reports the loss itself
    await client.connect();
    try { console.log(JSON.stringify(await fingerprint(client), null, 1)); } finally { await client.end(); }
    return 0;
  }
  if (command === 'compare' && paths.length === 2) {
    const [before, after] = paths.map(path => JSON.parse(readFileSync(path, 'utf8')));
    const found = differences(before, after);
    for (const line of found) console.log(line);
    console.log(found.length ? `${found.length} differences` : `No difference in ${Object.keys(before).length} entries.`);
    return found.length ? 1 : 0;
  }
  console.error('Usage: DATABASE_URL=... node scripts/database-restore-check.mjs fingerprint\n       node scripts/database-restore-check.mjs compare <before.json> <after.json>');
  return 2;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).then(status => { process.exitCode = status; }, error => {
    console.error(error instanceof Error ? error.message : 'The check failed.');
    process.exitCode = 2;
  });
}
