import { sql } from 'kysely';
import { formatISO } from '../domain/localDate.js';
import { formatMoney, parseMoney } from '../domain/money.js';
import { audit } from '../infra/audit.js';
import { rows } from '../infra/db/db.js';
import type { Ctx } from './context.js';
import { releaseAllocation } from './receipts.js';

/**
 * Cargos que aparecieron solos unos días antes de su ciclo (D-96) y que todavía se pueden retirar sin tocar dinero de nadie:
 * el ciclo no empezó, no se adelantó a mano y no tiene cobros, descuentos ni préstamos. Lo aplicado desde una reserva sí se puede
 * retirar, porque la reserva se restituye. Alias esperados: `mc` = member_charge, `c` = billing_cycle.
 */
export const withdrawableSql = (ctx: Ctx) => sql`(
  mc.status = 'issued' and c.start_date > ${formatISO(ctx.today)}::date and not c.emit_charges
  and not exists (select 1 from payment_allocation pa where pa.obligation_id = mc.obligation_id and pa.status = 'active' and pa.origin <> 'reservation')
  and not exists (select 1 from charge_adjustment ca where ca.obligation_id = mc.obligation_id and ca.status = 'active' and ca.kind <> 'quota_change')
  and not exists (select 1 from debt_conversion_item di where di.source_obligation_id = mc.obligation_id))`;

export interface UpcomingCharge { obligation_id: string; cycle_id: string; start_date: string; end_date: string; contact_name: string; net_amount: string; courtesy_id: string | null }

export async function withdrawableCharges(ctx: Ctx, where: ReturnType<typeof sql>): Promise<UpcomingCharge[]> {
  return rows<UpcomingCharge>(ctx.trx, sql<UpcomingCharge>`
    select mc.obligation_id, mc.cycle_id, c.start_date, c.end_date, ct.name as contact_name, mc.net_amount, mc.calc_snapshot->>'courtesyId' as courtesy_id
    from member_charge mc join billing_cycle c on c.id = mc.cycle_id and c.owner_id = mc.owner_id
    join contact ct on ct.id = mc.contact_id and ct.owner_id = mc.owner_id
    where mc.owner_id = ${ctx.ownerId} and ${withdrawableSql(ctx)} and ${where} order by c.start_date, mc.obligation_id`);
}

export const upcomingJson = (c: UpcomingCharge) => ({
  obligationId: c.obligation_id, contactName: c.contact_name, cycle: { start: c.start_date, end: c.end_date }, amount: formatMoney(parseMoney(c.net_amount)),
});

/** Borra cargos de ciclos que nunca empezaron. Quien llama garantiza que no quedan cobros activos. */
export async function dropCharges(ctx: Ctx, ids: string[]) {
  if (ids.length === 0) return;
  await sql`delete from payment_allocation where owner_id = ${ctx.ownerId} and obligation_id = any(${ids}::uuid[])`.execute(ctx.trx);
  await sql`delete from charge_adjustment where owner_id = ${ctx.ownerId} and obligation_id = any(${ids}::uuid[])`.execute(ctx.trx);
  await sql`delete from member_charge where owner_id = ${ctx.ownerId} and obligation_id = any(${ids}::uuid[])`.execute(ctx.trx);
  await sql`delete from receivable_obligation where owner_id = ${ctx.ownerId} and id = any(${ids}::uuid[])`.execute(ctx.trx);
}

/** Retira cargos adelantados: devuelve lo reservado a su reserva y el ciclo gastado a su cortesía. Si vuelven a tocar, se emiten de nuevo. */
export async function withdrawCharges(ctx: Ctx, charges: UpcomingCharge[], reason: string) {
  for (const c of charges) {
    const reserved = await rows<{ id: string }>(ctx.trx, sql<{ id: string }>`select id from payment_allocation where owner_id = ${ctx.ownerId} and obligation_id = ${c.obligation_id} and status = 'active' order by id`);
    for (const a of reserved) await releaseAllocation(ctx, a.id, reason);
    if (c.courtesy_id) {
      // Una cortesía por ciclos que se había agotado con este cargo vuelve a estar vigente.
      await sql`
        update courtesy set cycles_used = greatest(cycles_used - 1, 0),
          status = case when kind = 'cycles' and status = 'ended' and cycles_used >= cycles_total then 'active' else status end,
          ended_at = case when kind = 'cycles' and status = 'ended' and cycles_used >= cycles_total then null else ended_at end
        where owner_id = ${ctx.ownerId} and id = ${c.courtesy_id}`.execute(ctx.trx);
    }
    await audit(ctx.trx, { ownerId: ctx.ownerId, actorId: ctx.actorId, action: 'charge.withdraw', entityType: 'charge', entityId: c.obligation_id, reason, changes: { cycleStart: c.start_date, amount: formatMoney(parseMoney(c.net_amount)) } });
  }
  await dropCharges(ctx, charges.map((c) => c.obligation_id));
}
