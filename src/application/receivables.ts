import { sql } from 'kysely';
import { formatISO, parseISO } from '../domain/localDate.js';
import { formatMoney, parseMoney } from '../domain/money.js';
import { notFound, unprocessable } from '../http/errors.js';
import { audit } from '../infra/audit.js';
import { one, rows } from '../infra/db/db.js';
import { assertActiveCategory, usableCategory } from './categories.js';
import { ts, type Ctx } from './context.js';
import { activeAccount, createOperation, resolveDate, reverseOperationCore } from './operations.js';

const m = (v: bigint | string) => (typeof v === 'bigint' ? formatMoney(v) : formatMoney(parseMoney(v)));

/**
 * Cuentas por cobrar abiertas con su pendiente, para sumarlas a lo que debe cada persona (RN-P06, D-90).
 * Columnas: owner_id, contact_id, counterparty_name, due_date, pending.
 */
export const openReceivables = sql`(
  select r.owner_id, r.contact_id, r.counterparty_name, r.due_date,
         r.amount - coalesce((select sum(p.amount) from receivable_payment p where p.owner_id = r.owner_id and p.receivable_id = r.id and p.status = 'active'), 0.00) as pending
  from receivable r where r.status = 'open')`;

interface RecRow {
  id: string;
  contact_id: string | null;
  counterparty_name: string;
  contact_name: string | null;
  contact_phone: string | null;
  concept: string;
  amount: string;
  category_id: string | null;
  category_name: string | null;
  earned_on: string;
  due_date: string | null;
  remind_days_before: number | null;
  note: string | null;
  status: 'open' | 'paid' | 'cancelled';
  cancel_reason: string | null;
  version: number;
  created_at: unknown;
  paid_total: string;
}

interface PayRow {
  id: string;
  receivable_id: string;
  operation_id: string;
  amount: string;
  paid_on: string;
  note: string | null;
  status: 'active' | 'reversed';
  account_name: string | null;
  created_at: unknown;
}

const baseSel = sql`
  select r.id, r.contact_id, r.counterparty_name, c.name as contact_name, c.phone as contact_phone,
         r.concept, r.amount, r.category_id, cat.name as category_name,
         r.earned_on::text as earned_on, r.due_date::text as due_date, r.remind_days_before, r.note,
         r.status, r.cancel_reason, r.version, r.created_at,
         coalesce((select sum(p.amount) from receivable_payment p where p.owner_id = r.owner_id and p.receivable_id = r.id and p.status = 'active'), 0.00)::text as paid_total
  from receivable r
  left join contact c on c.owner_id = r.owner_id and c.id = r.contact_id
  left join category cat on cat.owner_id = r.owner_id and cat.id = r.category_id`;

function view(r: RecRow, todayIso: string) {
  const total = parseMoney(r.amount);
  const paid = parseMoney(r.paid_total);
  const pending = total > paid ? total - paid : 0n;
  const overdue = r.status === 'open' && !!r.due_date && r.due_date < todayIso && pending > 0n;
  return {
    id: r.id,
    contactId: r.contact_id,
    counterpartyName: r.contact_name ?? r.counterparty_name,
    contactPhone: r.contact_phone,
    concept: r.concept,
    amount: m(total),
    paid: m(paid),
    pending: m(pending),
    category: r.category_id && r.category_name ? { id: r.category_id, name: r.category_name } : null,
    earnedOn: r.earned_on,
    dueDate: r.due_date,
    remindDaysBefore: r.remind_days_before,
    note: r.note,
    status: r.status,
    overdue,
    cancelReason: r.cancel_reason,
    version: r.version,
    createdAt: ts(r.created_at),
  };
}

export async function listReceivables(ctx: Ctx, q: { status?: string; contactId?: string } = {}) {
  const todayIso = formatISO(ctx.today);
  const list = await rows<RecRow>(ctx.trx, sql<RecRow>`
    ${baseSel}
    where r.owner_id = ${ctx.ownerId}
      ${q.status ? sql`and r.status = ${q.status}` : sql``}
      ${q.contactId ? sql`and r.contact_id = ${q.contactId}` : sql``}
    order by
      case r.status when 'open' then 0 when 'paid' then 1 else 2 end,
      r.due_date nulls last,
      r.created_at desc`);
  return list.map((r) => view(r, todayIso));
}

export async function getReceivable(ctx: Ctx, id: string) {
  const todayIso = formatISO(ctx.today);
  const r = await one<RecRow>(ctx.trx, sql<RecRow>`${baseSel} where r.owner_id = ${ctx.ownerId} and r.id = ${id}`);
  if (!r) throw notFound('Receivable');
  const pays = await rows<PayRow>(ctx.trx, sql<PayRow>`
    select p.id, p.receivable_id, p.operation_id, p.amount::text as amount, p.paid_on::text as paid_on,
           p.note, p.status, a.name as account_name, p.created_at
    from receivable_payment p
    left join account_entry e on e.owner_id = p.owner_id and e.operation_id = p.operation_id and e.amount > 0
    left join account a on a.owner_id = e.owner_id and a.id = e.account_id
    where p.owner_id = ${ctx.ownerId} and p.receivable_id = ${id}
    order by p.paid_on desc, p.created_at desc`);
  return {
    ...view(r, todayIso),
    payments: pays.map((p) => ({
      id: p.id,
      operationId: p.operation_id,
      amount: m(p.amount),
      paidOn: p.paid_on,
      note: p.note,
      status: p.status,
      accountName: p.account_name,
      createdAt: ts(p.created_at),
    })),
  };
}

export interface CreateReceivableInput {
  contactId?: string | null;
  counterpartyName?: string | null;
  concept: string;
  amount: string;
  categoryId?: string | null;
  earnedOn?: string;
  dueDate?: string | null;
  remindDaysBefore?: number | null;
  note?: string | null;
}

/** Registra una cuenta por cobrar (sin tocar cuentas ni saldo hasta que realmente te paguen). */
export async function createReceivable(ctx: Ctx, i: CreateReceivableInput) {
  const amount = parseMoney(i.amount);
  if (amount <= 0n) throw unprocessable('VALIDATION_ERROR', 'El monto debe ser mayor a S/ 0.00');
  const concept = i.concept.trim();
  if (!concept) throw unprocessable('VALIDATION_ERROR', 'Indica el concepto de la cuenta por cobrar');

  let counterparty = i.counterpartyName?.trim() ?? '';
  if (i.contactId) {
    const c = await one<{ name: string; status: string }>(ctx.trx, sql<{ name: string; status: string }>`
      select name, status from contact where owner_id = ${ctx.ownerId} and id = ${i.contactId}`);
    if (!c) throw notFound('Contact');
    if (c.status !== 'active') throw unprocessable('CONTACT_ARCHIVED', 'El contacto está archivado');
    counterparty = c.name;
  }
  if (!counterparty) throw unprocessable('VALIDATION_ERROR', 'Elige una persona o escribe quién te debe');
  if (i.categoryId) await assertActiveCategory(ctx, i.categoryId, 'income');

  const earnedDate = resolveDate(ctx, i.earnedOn);
  const earnedOn = formatISO(earnedDate);
  if (i.dueDate && parseISO(i.dueDate) < earnedDate) {
    throw unprocessable('VALIDATION_ERROR', 'La fecha de cobro no puede ser anterior a la fecha registrada');
  }
  const remindDaysBefore = i.dueDate ? (i.remindDaysBefore ?? null) : null;

  const row = await one<{ id: string }>(ctx.trx, sql<{ id: string }>`
    insert into receivable (owner_id, contact_id, counterparty_name, concept, amount, category_id, earned_on, due_date, remind_days_before, note)
    values (${ctx.ownerId}, ${i.contactId ?? null}, ${counterparty}, ${concept}, ${m(amount)}, ${i.categoryId ?? null}, ${earnedOn}, ${i.dueDate ?? null}, ${remindDaysBefore}, ${i.note?.trim() || null})
    returning id`);

  await audit(ctx.trx, {
    ownerId: ctx.ownerId,
    actorId: ctx.actorId,
    action: 'receivable.create',
    entityType: 'receivable',
    entityId: row!.id,
    changes: { counterparty, concept, amount: m(amount), dueDate: i.dueDate ?? null, remindDaysBefore },
  });
  return getReceivable(ctx, row!.id);
}

export interface UpdateReceivableInput {
  dueDate?: string | null;
  remindDaysBefore?: number | null;
}

/** Actualiza fecha de cobro o recordatorio de una cuenta por cobrar abierta. */
export async function updateReceivable(ctx: Ctx, id: string, i: UpdateReceivableInput) {
  const cur = await one<{ id: string; status: string; earned_on: string; due_date: string | null; remind_days_before: number | null }>(ctx.trx, sql`
    select id, status, earned_on::text as earned_on, due_date::text as due_date, remind_days_before
    from receivable where owner_id = ${ctx.ownerId} and id = ${id} for update`);
  if (!cur) throw notFound('Receivable');
  if (cur.status !== 'open') throw unprocessable('RECEIVABLE_CLOSED', 'Solo puedes editar cuentas por cobrar abiertas');

  const nextDue = i.dueDate !== undefined ? i.dueDate : cur.due_date;
  if (nextDue && parseISO(nextDue) < parseISO(cur.earned_on)) {
    throw unprocessable('VALIDATION_ERROR', 'La fecha de cobro no puede ser anterior a la fecha registrada');
  }
  const nextRemind = nextDue ? (i.remindDaysBefore !== undefined ? i.remindDaysBefore : cur.remind_days_before) : null;

  await sql`
    update receivable
    set due_date = ${nextDue}, remind_days_before = ${nextRemind}, version = version + 1
    where owner_id = ${ctx.ownerId} and id = ${id}`.execute(ctx.trx);

  await audit(ctx.trx, {
    ownerId: ctx.ownerId,
    actorId: ctx.actorId,
    action: 'receivable.update',
    entityType: 'receivable',
    entityId: id,
    changes: { dueDate: nextDue, remindDaysBefore: nextRemind },
  });
  return getReceivable(ctx, id);
}

export interface CollectReceivableInput {
  accountId: string;
  amount?: string;
  paidOn?: string;
  note?: string | null;
}

/** Cobra total o parcialmente una cuenta por cobrar: crea un INGRESO real en la cuenta elegida. */
export async function collectReceivable(ctx: Ctx, id: string, i: CollectReceivableInput) {
  const locked = await one<{ id: string; status: string; amount: string; concept: string; contact_id: string | null; category_id: string | null; counterparty_name: string }>(ctx.trx, sql`
    select id, status, amount::text as amount, concept, contact_id, category_id, counterparty_name
    from receivable where owner_id = ${ctx.ownerId} and id = ${id} for update`);
  if (!locked) throw notFound('Receivable');
  if (locked.status !== 'open') throw unprocessable('RECEIVABLE_CLOSED', 'Esta cuenta por cobrar ya no está abierta');

  const paidRow = await one<{ paid: string }>(ctx.trx, sql<{ paid: string }>`
    select coalesce(sum(amount), 0.00)::text as paid from receivable_payment
    where owner_id = ${ctx.ownerId} and receivable_id = ${id} and status = 'active'`);
  const total = parseMoney(locked.amount);
  const paidSoFar = parseMoney(paidRow!.paid);
  const pending = total - paidSoFar;
  if (pending <= 0n) throw unprocessable('RECEIVABLE_CLOSED', 'Esta cuenta por cobrar ya está saldada');

  const amt = i.amount ? parseMoney(i.amount) : pending;
  if (amt <= 0n) throw unprocessable('VALIDATION_ERROR', 'El monto a cobrar debe ser mayor a S/ 0.00');
  if (amt > pending) throw unprocessable('AMOUNT_EXCEEDS_PENDING', `Solo falta cobrar ${m(pending)}`, { pending: m(pending) });

  const acc = await activeAccount(ctx, i.accountId);
  if (acc.type === 'credit') {
    throw unprocessable('INVALID_ACCOUNT_TYPE', 'El cobro debe entrar a una cuenta propia (efectivo, banco o billetera), no a una tarjeta de crédito');
  }

  const paidOn = formatISO(resolveDate(ctx, i.paidOn));
  const desc = i.note?.trim() ? `${locked.concept} · ${i.note.trim()}` : `Cobro: ${locked.concept}`;
  const op = await createOperation(ctx, {
    kind: 'income',
    accountId: i.accountId,
    amount: m(amt),
    date: paidOn,
    description: desc.slice(0, 200),
    categoryId: await usableCategory(ctx, locked.category_id, 'income'), // una cuenta por cobrar no se recategoriza: el cobro no puede quedar bloqueado
    contactId: locked.contact_id,
  });

  const pay = await one<{ id: string }>(ctx.trx, sql<{ id: string }>`
    insert into receivable_payment (owner_id, receivable_id, operation_id, amount, paid_on, note)
    values (${ctx.ownerId}, ${id}, ${op.id}, ${m(amt)}, ${paidOn}, ${i.note?.trim() || null})
    returning id`);

  const nextStatus = paidSoFar + amt >= total ? 'paid' : 'open';
  if (nextStatus === 'paid') {
    await sql`update receivable set status = 'paid' where owner_id = ${ctx.ownerId} and id = ${id}`.execute(ctx.trx);
  }

  await audit(ctx.trx, {
    ownerId: ctx.ownerId,
    actorId: ctx.actorId,
    action: 'receivable.collect',
    entityType: 'receivable',
    entityId: id,
    changes: { paymentId: pay!.id, operationId: op.id, amount: m(amt), status: nextStatus },
  });
  return { paymentId: pay!.id, operationId: op.id, receivable: await getReceivable(ctx, id) };
}

/** Revierte un cobro de cuenta por cobrar: revierte el ingreso real y reabre el pendiente. */
export async function reverseReceivablePayment(ctx: Ctx, paymentId: string, reason: string) {
  const p = await one<{ id: string; receivable_id: string; operation_id: string; status: string }>(ctx.trx, sql`
    select id, receivable_id, operation_id, status from receivable_payment
    where owner_id = ${ctx.ownerId} and id = ${paymentId} for update`);
  if (!p) throw notFound('ReceivablePayment');
  if (p.status !== 'active') throw unprocessable('PAYMENT_ALREADY_REVERSED', 'Este cobro ya fue revertido');

  // Antes de D-87 el ingreso podía revertirse suelto desde Movimientos y dejaba el cobro bloqueado: si ya está revertido, solo se reabre la deuda.
  const op = await one<{ status: string }>(ctx.trx, sql<{ status: string }>`select status from financial_operation where owner_id = ${ctx.ownerId} and id = ${p.operation_id} for update`);
  if (op?.status !== 'reversed') await reverseOperationCore(ctx, p.operation_id, reason, undefined, { allowLinked: true });
  await sql`update receivable_payment set status = 'reversed' where owner_id = ${ctx.ownerId} and id = ${paymentId}`.execute(ctx.trx);
  await sql`update receivable set status = 'open' where owner_id = ${ctx.ownerId} and id = ${p.receivable_id} and status = 'paid'`.execute(ctx.trx);

  await audit(ctx.trx, {
    ownerId: ctx.ownerId,
    actorId: ctx.actorId,
    action: 'receivable.payment_reverse',
    entityType: 'receivable',
    entityId: p.receivable_id,
    reason,
    changes: { paymentId },
  });
  return getReceivable(ctx, p.receivable_id);
}

/** Anula una cuenta por cobrar que no tiene cobros activos. */
export async function cancelReceivable(ctx: Ctx, id: string, reason: string) {
  const r = await one<{ id: string; status: string }>(ctx.trx, sql`
    select id, status from receivable where owner_id = ${ctx.ownerId} and id = ${id} for update`);
  if (!r) throw notFound('Receivable');
  if (r.status !== 'open') throw unprocessable('RECEIVABLE_CLOSED', 'Solo se puede anular una cuenta por cobrar abierta');

  const hasPay = await one(ctx.trx, sql`
    select 1 from receivable_payment where owner_id = ${ctx.ownerId} and receivable_id = ${id} and status = 'active'`);
  if (hasPay) {
    throw unprocessable('RECEIVABLE_HAS_PAYMENTS', 'Primero revierte los cobros registrados antes de anular esta cuenta por cobrar');
  }

  await sql`update receivable set status = 'cancelled', cancel_reason = ${reason.trim()} where owner_id = ${ctx.ownerId} and id = ${id}`.execute(ctx.trx);
  await audit(ctx.trx, {
    ownerId: ctx.ownerId,
    actorId: ctx.actorId,
    action: 'receivable.cancel',
    entityType: 'receivable',
    entityId: id,
    reason,
  });
  return getReceivable(ctx, id);
}
