import { sql } from 'kysely';
import { formatISO, parseISO } from '../domain/localDate.js';
import { formatMoney, parseMoney } from '../domain/money.js';
import { notFound, unprocessable } from '../http/errors.js';
import { audit } from '../infra/audit.js';
import { one, rows } from '../infra/db/db.js';
import { DELETED_ACCOUNT_MARKER } from './accounts.js';
import { impactOf } from './budgets.js';
import { assertActiveCategory } from './categories.js';
import { autoClassify, decisionsOf } from './classification.js';
import { applyDeductions, decideReserve, type Deduction } from './goals.js';
import type { Ctx } from './context.js';
import { ts } from './context.js';

export interface CreateOperationInput {
  kind: 'income' | 'expense' | 'transfer';
  accountId: string;
  toAccountId?: string;
  amount: string;
  date?: string;
  description?: string;
  categoryId?: string | null;
  contactId?: string | null;
  /** Si el egreso usa dinero reservado para metas: de qué metas se descuenta (RN-GO04). */
  goalDeductions?: Deduction[];
  /** …o se acepta que lo reservado quede por encima del saldo. */
  acceptReserveShortfall?: boolean;
  /** Acepta que la cuenta quede en negativo (D-94). */
  acceptNegativeBalance?: boolean;
  /** Naturaleza del movimiento (por defecto ordinario). */
  concept?: 'ordinary' | 'loan_payment';
  /** Hora local HH:MM, opcional (comprobantes). */
  time?: string | null;
  /** Procedencia del movimiento (captura por correo o foto). */
  source?: 'manual' | 'email' | 'photo';
}

/** Cuenta activa del propietario, bloqueada para escritura. */
export async function activeAccount(ctx: Ctx, id: string) {
  const a = await one<{ id: string; status: string; type: string; currency: string }>(ctx.trx, sql<{ id: string; status: string; type: string; currency: string }>`
    select id, status, type, currency from account where owner_id = ${ctx.ownerId} and id = ${id} for share`);
  if (!a) throw notFound('Account');
  if (a.status !== 'active') throw unprocessable('ACCOUNT_ARCHIVED', 'The account is archived');
  return a;
}

/** Verifica que la fila exista y sea del propietario; si no, 404 (no se revela si pertenece a otro). */
export async function requireOwned(ctx: Ctx, table: 'contact' | 'category' | 'account', id: string) {
  const r = await one(ctx.trx, sql`select 1 as ok from ${sql.table(table)} where owner_id = ${ctx.ownerId} and id = ${id}`);
  if (!r) throw notFound(table);
}

export function resolveDate(ctx: Ctx, date?: string) {
  const d = date ? parseISO(date) : ctx.today;
  if (d > ctx.today) throw unprocessable('FUTURE_DATE_NOT_ALLOWED', 'La fecha no puede ser posterior a hoy');
  return d;
}

/** Inserta una operación y sus asientos. Usado también por cobros y pagos al proveedor. */
export async function insertOperation(
  ctx: Ctx,
  o: { kind: 'income' | 'expense' | 'transfer' | 'adjustment'; date: number; time?: string | null; description?: string; contactId?: string | null; categoryId?: string | null; source?: string; concept?: 'ordinary' | 'loan_disbursement' | 'loan_payment' | 'reconciliation' },
  entries: Array<{ accountId: string; amount: bigint }>,
) {
  const op = await one<{ id: string }>(ctx.trx, sql<{ id: string }>`
    insert into financial_operation (owner_id, kind, occurred_on, occurred_time, description, contact_id, category_id, source, concept, created_by)
    values (${ctx.ownerId}, ${o.kind}, ${formatISO(o.date)}, ${o.time ?? null}, ${o.description ?? ''}, ${o.contactId ?? null}, ${o.categoryId ?? null}, ${o.source ?? 'manual'}, ${o.concept ?? 'ordinary'}, ${ctx.actorId})
    returning id`);
  for (const e of entries) {
    await sql`insert into account_entry (owner_id, operation_id, account_id, amount) values (${ctx.ownerId}, ${op!.id}, ${e.accountId}, ${formatMoney(e.amount)})`.execute(ctx.trx);
  }
  return op!.id;
}

export async function createOperation(ctx: Ctx, i: CreateOperationInput) {
  const amount = parseMoney(i.amount);
  if (amount <= 0n) throw unprocessable('VALIDATION_ERROR', 'El importe debe ser positivo');
  const date = resolveDate(ctx, i.date);
  const from = await activeAccount(ctx, i.accountId);
  if (i.kind === 'income' && from.type === 'credit') throw unprocessable('VALIDATION_ERROR', 'Un ingreso no se registra en una tarjeta de crédito; usa una transferencia para pagarla');
  if (i.contactId) await requireOwned(ctx, 'contact', i.contactId);
  if (i.categoryId) await assertActiveCategory(ctx, i.categoryId, i.kind === 'transfer' ? undefined : i.kind);

  let entries: Array<{ accountId: string; amount: bigint }>;
  if (i.kind === 'transfer') {
    if (!i.toAccountId) throw unprocessable('VALIDATION_ERROR', 'toAccountId es obligatorio en una transferencia');
    if (i.toAccountId === i.accountId) throw unprocessable('VALIDATION_ERROR', 'Las cuentas de origen y destino deben ser distintas');
    const to = await activeAccount(ctx, i.toAccountId);
    if (to.currency !== from.currency) throw unprocessable('CURRENCY_MISMATCH', 'Las cuentas tienen monedas distintas');
    entries = [{ accountId: i.accountId, amount: -amount }, { accountId: i.toAccountId, amount }];
  } else {
    entries = [{ accountId: i.accountId, amount: i.kind === 'income' ? amount : -amount }];
  }
  // Un egreso que se come dinero reservado para una meta se decide ANTES de confirmar (RN-GO04).
  const deductions: Deduction[] = i.kind === 'income' ? [] : await decideReserve(ctx, i.accountId, amount, i);
  const id = await insertOperation(ctx, { kind: i.kind, date, time: i.time, concept: i.concept, description: i.description, contactId: i.contactId, categoryId: i.categoryId, source: i.source }, entries);
  if (deductions.length > 0) await applyDeductions(ctx, i.accountId, id, deductions);
  await audit(ctx.trx, { ownerId: ctx.ownerId, actorId: ctx.actorId, action: `operation.${i.kind}`, entityType: 'financial_operation', entityId: id, changes: { amount: formatMoney(amount) } });
  // Sin categoría elegida, mandan las reglas del usuario (RN-CL04): `assign` la fija y `suggest` solo la propone.
  const classification = !i.categoryId && i.kind !== 'transfer'
    ? await autoClassify(ctx, id, { accountId: i.accountId, direction: i.kind, amount, text: i.description ?? '' })
    : null;
  const created = await getOperation(ctx, id);
  // Avisos de presupuesto: informan, nunca bloquean el gasto (RN-BU01).
  const budgetImpact = i.kind === 'expense' ? await impactOf(ctx, created.category?.id ?? null, date) : [];
  return { ...created, classification, budgetImpact };
}

/** Vínculos de una operación con registros de dominio (cobros, pagos, préstamos, tarjetas) que deben gestionarse desde su propio registro. */
export async function operationLinks(ctx: Ctx, id: string) {
  const r = await one<{
    receipt_id: string | null; supplier_payment_id: string | null; refund_id: string | null;
    bank_loan_payment_id: string | null; loan_payment_id: string | null; loan_disbursement_id: string | null;
    card_statement_payment_id: string | null; installment_plan_id: string | null; receivable_payment_id: string | null; receivable_id: string | null;
  }>(ctx.trx, sql`
    select (select id from receipt where owner_id = ${ctx.ownerId} and operation_id = ${id} limit 1) as receipt_id,
           (select id from supplier_payment where owner_id = ${ctx.ownerId} and operation_id = ${id} limit 1) as supplier_payment_id,
           (select id from refund where owner_id = ${ctx.ownerId} and operation_id = ${id} limit 1) as refund_id,
           (select id from bank_loan_payment where owner_id = ${ctx.ownerId} and operation_id = ${id} limit 1) as bank_loan_payment_id,
           (select id from loan_payment where owner_id = ${ctx.ownerId} and operation_id = ${id} limit 1) as loan_payment_id,
           (select id from loan where owner_id = ${ctx.ownerId} and disbursement_operation_id = ${id} limit 1) as loan_disbursement_id,
           (select id from card_statement_payment where owner_id = ${ctx.ownerId} and operation_id = ${id} and status = 'active' limit 1) as card_statement_payment_id,
           (select id from card_installment_plan where owner_id = ${ctx.ownerId} and operation_id = ${id} and status = 'active' limit 1) as installment_plan_id,
           (select id from receivable_payment where owner_id = ${ctx.ownerId} and operation_id = ${id} limit 1) as receivable_payment_id,
           (select receivable_id from receivable_payment where owner_id = ${ctx.ownerId} and operation_id = ${id} limit 1) as receivable_id`);
  return {
    receiptId: r?.receipt_id ?? null,
    supplierPaymentId: r?.supplier_payment_id ?? null,
    refundId: r?.refund_id ?? null,
    bankLoanPaymentId: r?.bank_loan_payment_id ?? null,
    loanPaymentId: r?.loan_payment_id ?? null,
    loanDisbursementId: r?.loan_disbursement_id ?? null,
    cardStatementPaymentId: r?.card_statement_payment_id ?? null,
    installmentPlanId: r?.installment_plan_id ?? null,
    receivablePaymentId: r?.receivable_payment_id ?? null,
    /** Cuenta por cobrar a la que pertenece el cobro: desde allí se revierte. */
    receivableId: r?.receivable_id ?? null,
  };
}

export const hasOperationLink = (l: Awaited<ReturnType<typeof operationLinks>>) =>
  !!(l.receiptId || l.supplierPaymentId || l.refundId || l.bankLoanPaymentId || l.loanPaymentId || l.loanDisbursementId || l.cardStatementPaymentId || l.installmentPlanId || l.receivablePaymentId);

export async function getOperation(ctx: Ctx, id: string) {
  const op = await one<{ id: string; kind: string; occurred_on: string; description: string; status: string; reversal_of_id: string | null; reason: string | null; version: number; created_at: unknown; contact_id: string | null; category_id: string | null; category_name: string | null; concept: string; occurred_time: string | null }>(
    ctx.trx, sql`select o.id, o.kind, o.occurred_on, o.occurred_time, o.description, o.status, o.reversal_of_id, o.reason, o.version, o.created_at, o.contact_id, o.category_id, o.concept, c.name as category_name
      from financial_operation o left join category c on c.id = o.category_id and c.owner_id = o.owner_id where o.owner_id = ${ctx.ownerId} and o.id = ${id}`);
  if (!op) throw notFound('Operation');
  const es = await rows<{ account_id: string; account_name: string; account_deleted: boolean; amount: string }>(ctx.trx, sql`
    select e.account_id, a.name as account_name, (a.status = 'archived' and coalesce(a.icon, '') = ${DELETED_ACCOUNT_MARKER}) as account_deleted, e.amount
    from account_entry e join account a on a.id = e.account_id and a.owner_id = e.owner_id
    where e.owner_id = ${ctx.ownerId} and e.operation_id = ${id} order by e.amount`);
  const links = await operationLinks(ctx, id);
  return {
    links,
    id: op.id, kind: op.kind, occurredOn: op.occurred_on, occurredTime: op.occurred_time ? op.occurred_time.slice(0, 5) : null, description: op.description, status: op.status,
    reversalOfId: op.reversal_of_id, reason: op.reason, version: op.version, createdAt: ts(op.created_at),
    concept: op.concept, contactId: op.contact_id, category: op.category_id ? { id: op.category_id, name: op.category_name } : null, classificationTrail: await decisionsOf(ctx, id),
    entries: es.map((e) => ({ accountId: e.account_id, accountName: e.account_name, accountDeleted: e.account_deleted, amount: formatMoney(parseMoney(e.amount, { allowNegative: true })) })),
  };
}

/**
 * Crea la operación contraria y marca la original como revertida; nunca borra evidencia (RN-V05).
 * Usado por la ruta pública (que rechaza operaciones ligadas a otros registros) y por los flujos que revierten sus propios registros.
 */
export async function reverseOperationCore(ctx: Ctx, id: string, reason: string, date?: string, opts: { allowLinked?: boolean } = {}) {
  const op = await one<{ id: string; kind: string; status: string; description: string; occurred_on: string }>(ctx.trx, sql<{ id: string; kind: string; status: string; description: string; occurred_on: string }>`
    select id, kind, status, description, occurred_on from financial_operation where owner_id = ${ctx.ownerId} and id = ${id} for update`);
  if (!op) throw notFound('Operation');
  if (op.status === 'reversed' || op.kind === 'reversal') throw unprocessable('ALREADY_REVERSED', 'The operation is already reversed or is itself a reversal');

  if (!opts.allowLinked) {
    const links = await operationLinks(ctx, id);
    if (hasOperationLink(links)) throw unprocessable('OPERATION_LINKED', 'Este movimiento respalda un cobro, una devolución, un préstamo, una tarjeta o un pago a proveedor: reviértelo desde ese registro', { links });
  }

  const es = await rows<{ account_id: string; amount: string }>(ctx.trx, sql`select account_id, amount from account_entry where owner_id = ${ctx.ownerId} and operation_id = ${id}`);
  // Nada se anula antes de que ocurra (D-97). Sin fecha: hoy, salvo que el original sea de «mañana» por un cambio de zona horaria.
  const original = parseISO(op.occurred_on);
  const d = date ? resolveDate(ctx, date) : Math.max(ctx.today, original);
  if (d < original) throw unprocessable('REVERSAL_BEFORE_ORIGINAL', 'La reversión no puede tener una fecha anterior a la del movimiento original', { occurredOn: op.occurred_on });
  const revDesc = op.description.trim() ? `Reversión: ${op.description.trim()}` : 'Reversión de movimiento';
  const rev = await one<{ id: string }>(ctx.trx, sql<{ id: string }>`
    insert into financial_operation (owner_id, kind, occurred_on, description, reversal_of_id, reason, created_by)
    values (${ctx.ownerId}, 'reversal', ${formatISO(d)}, ${revDesc}, ${id}, ${reason}, ${ctx.actorId}) returning id`);
  for (const e of es) {
    await sql`insert into account_entry (owner_id, operation_id, account_id, amount) values (${ctx.ownerId}, ${rev!.id}, ${e.account_id}, ${formatMoney(-parseMoney(e.amount, { allowNegative: true }))})`.execute(ctx.trx);
  }
  await sql`update financial_operation set status = 'reversed' where owner_id = ${ctx.ownerId} and id = ${id}`.execute(ctx.trx);

  // Compensa aportes/deducciones de metas ligados a esta operación para no dejar reservas fantasma ni perder descuentos.
  const goalContribs = await rows<{ goal_id: string; account_id: string; amount: string; kind: string }>(ctx.trx, sql`
    select goal_id, account_id, amount, kind from goal_contribution
    where owner_id = ${ctx.ownerId} and operation_id = ${id} and kind in ('transfer', 'spend')`);
  for (const gc of goalContribs) {
    let amt = parseMoney(gc.amount, { allowNegative: true });
    if (amt > 0n) {
      // Si parte de lo transferido ya se liberó de la meta, solo se retira lo que queda: una reserva nunca baja de cero.
      const have = parseMoney((await one<{ r: string }>(ctx.trx, sql<{ r: string }>`
        select coalesce(sum(amount), 0.00) as r from goal_contribution where owner_id = ${ctx.ownerId} and goal_id = ${gc.goal_id} and account_id = ${gc.account_id}`))!.r, { allowNegative: true });
      if (have < amt) amt = have > 0n ? have : 0n;
    }
    if (amt === 0n) continue;
    const compKind = amt > 0n ? 'release' : 'reserve';
    await sql`
      insert into goal_contribution (owner_id, goal_id, account_id, amount, kind, operation_id, note, created_by)
      values (${ctx.ownerId}, ${gc.goal_id}, ${gc.account_id}, ${formatMoney(-amt)}, ${compKind}, ${null}, 'Compensado por reversión de movimiento', ${ctx.actorId})`.execute(ctx.trx);
  }

  await audit(ctx.trx, { ownerId: ctx.ownerId, actorId: ctx.actorId, action: 'operation.reverse', entityType: 'financial_operation', entityId: id, reason });
  return rev!.id;
}

export async function reverseOperation(ctx: Ctx, id: string, reason: string, date?: string) {
  return getOperation(ctx, await reverseOperationCore(ctx, id, reason, date));
}

export interface OperationListQuery {
  status?: 'confirmed' | 'reversed'; kind?: 'income' | 'expense' | 'transfer' | 'adjustment' | 'reversal' | 'opening'; accountId?: string; categoryId?: string;
  uncategorized?: boolean; from?: string; to?: string; q?: string; limit: number; offset: number;
}

/** Movimientos con filtros. Una categoría incluye sus subcategorías. «Sin categoría» excluye cobros y devoluciones: no se clasifican como ingreso ganado (RN-CL08). */
export async function listOperations(ctx: Ctx, q: OperationListQuery) {
  const r = await rows<{
    id: string; kind: string; occurred_on: string; description: string; status: string; category_id: string | null; category_name: string | null; contact_id: string | null; concept: string;
    account_id: string | null; account_name: string | null; account_deleted: boolean | null;
    to_account_id: string | null; to_account_name: string | null; to_account_deleted: boolean | null;
    amount: string | null; is_receipt: boolean; is_refund: boolean; is_supplier: boolean;
  }>(ctx.trx, sql`
    select o.id, o.kind, o.occurred_on, o.description, o.status, o.category_id, c.name as category_name, o.contact_id, o.concept,
      ae1.account_id, a1.name as account_name, (a1.status = 'archived' and coalesce(a1.icon, '') = ${DELETED_ACCOUNT_MARKER}) as account_deleted,
      ae2.account_id as to_account_id, a2.name as to_account_name, (a2.status = 'archived' and coalesce(a2.icon, '') = ${DELETED_ACCOUNT_MARKER}) as to_account_deleted,
      case when o.kind = 'transfer' then (select max(e.amount) from account_entry e where e.operation_id = o.id)
           else (select sum(e.amount) from account_entry e where e.operation_id = o.id) end as amount,
      exists(select 1 from receipt r where r.operation_id = o.id) as is_receipt,
      exists(select 1 from refund f where f.operation_id = o.id) as is_refund,
      exists(select 1 from supplier_payment s where s.operation_id = o.id) as is_supplier
    from financial_operation o
    left join category c on c.id = o.category_id and c.owner_id = o.owner_id
    left join lateral (select e.account_id from account_entry e where e.operation_id = o.id order by e.amount limit 1) ae1 on true
    left join account a1 on a1.id = ae1.account_id and a1.owner_id = o.owner_id
    left join lateral (select e.account_id from account_entry e where e.operation_id = o.id order by e.amount desc limit 1) ae2 on o.kind = 'transfer'
    left join account a2 on a2.id = ae2.account_id and a2.owner_id = o.owner_id
    where o.owner_id = ${ctx.ownerId}
      and (${q.status ?? null}::text is null or o.status = ${q.status ?? null})
      and (${q.kind ?? null}::text is null or o.kind = ${q.kind ?? null})
      and (${q.categoryId ?? null}::uuid is null or o.category_id = ${q.categoryId ?? null} or c.parent_id = ${q.categoryId ?? null})
      and (${q.from ?? null}::date is null or o.occurred_on >= ${q.from ?? null}::date)
      and (${q.to ?? null}::date is null or o.occurred_on <= ${q.to ?? null}::date)
      and (${q.q ?? null}::text is null or o.description ilike '%' || ${q.q ?? null} || '%')
      and (${q.accountId ?? null}::uuid is null or exists(select 1 from account_entry e where e.operation_id = o.id and e.account_id = ${q.accountId ?? null}))
      and (${q.uncategorized ? true : null}::boolean is null or (o.category_id is null and o.kind in ('income','expense') and o.status = 'confirmed'
           and not exists(select 1 from receipt r where r.operation_id = o.id) and not exists(select 1 from refund f where f.operation_id = o.id)))
    order by o.occurred_on desc, o.created_at desc, o.id limit ${q.limit + 1} offset ${q.offset}`);
  const page = r.slice(0, q.limit);
  return {
    items: page.map((x) => ({
      id: x.id, kind: x.kind, concept: x.concept, occurredOn: x.occurred_on, description: x.description, status: x.status,
      category: x.category_id ? { id: x.category_id, name: x.category_name } : null, contactId: x.contact_id,
      accountId: x.account_id, accountName: x.account_name, accountDeleted: !!x.account_deleted,
      toAccountId: x.kind === 'transfer' ? x.to_account_id : null,
      toAccountName: x.kind === 'transfer' ? x.to_account_name : null,
      toAccountDeleted: x.kind === 'transfer' ? !!x.to_account_deleted : false,
      amount: formatMoney(parseMoney(x.amount ?? '0', { allowNegative: true })),
      links: { receipt: x.is_receipt, refund: x.is_refund, supplierPayment: x.is_supplier },
    })),
    nextCursor: r.length > q.limit ? Buffer.from(String(q.offset + q.limit)).toString('base64url') : null,
  };
}
