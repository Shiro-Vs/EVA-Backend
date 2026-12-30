import { sql } from 'kysely';
import { conflict } from '../http/errors.js';
import { one } from '../infra/db/db.js';
import type { Ctx } from './context.js';

const KIND = {
  account: { code: 'ACCOUNT_NAME_EXISTS', message: (n: string) => `Ya tienes una cuenta llamada «${n}»: usa otro nombre para no confundirlas` },
  contact: { code: 'CONTACT_NAME_EXISTS', message: (n: string) => `Ya tienes un contacto llamado «${n}»: agrega un apellido o un apodo para distinguirlos` },
} as const;

/** Compara sin distinguir mayúsculas ni espacios de más. */
export const sameName = (a: string, b: string) => clean(a) === clean(b);
const clean = (s: string) => s.trim().replace(/\s+/g, ' ').toLowerCase();

/**
 * Dos cuentas o dos contactos activos no pueden llamarse igual (D-97). Lo archivado no cuenta hasta que se restaura.
 * No es una restricción de la base porque ya puede haber repetidos de antes: esos siguen funcionando hasta que se renombren.
 */
export async function assertUniqueName(ctx: Ctx, table: keyof typeof KIND, name: string, exceptId?: string) {
  // Serializa las altas simultáneas del mismo propietario: sin esto, dos peticiones a la vez crearían dos «Juan».
  await sql`select pg_advisory_xact_lock(hashtextextended(${`${table}:${ctx.ownerId}`}, 0))`.execute(ctx.trx);
  const dup = await one<{ id: string; name: string }>(ctx.trx, sql<{ id: string; name: string }>`
    select id, name from ${sql.table(table)}
    where owner_id = ${ctx.ownerId} and status = 'active' and (${exceptId ?? null}::uuid is null or id <> ${exceptId ?? null})
      and lower(regexp_replace(btrim(name), '\\s+', ' ', 'g')) = lower(regexp_replace(btrim(${name}::text), '\\s+', ' ', 'g')) limit 1`);
  if (dup) throw conflict(KIND[table].code, KIND[table].message(dup.name), { existingId: dup.id });
}
