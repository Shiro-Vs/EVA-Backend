import { afterAll, describe, expect, it } from 'vitest';
import { makeApi } from '../helpers/api.js';
import { pool } from '../helpers/db.js';
import { createAccount, createContact, createService, joinSeat } from '../helpers/scenarios.js';

// Reglas decididas el 29-dic-2026: D-87 (cobros enlazados), D-88 (préstamo pagado), D-89 (metas al corregir y en toda salida de dinero),
// D-90 (deuda del contacto), D-91 (cuentas con reservas), D-92 (saldo a favor al eliminar un servicio), D-93 (restaurar sin rellenar), D-94 (saldo negativo) y D-95 (zona horaria).
const CRON = 'secreto-del-trabajo-1234';
const api = makeApi({ env: { CRON_SECRET: CRON } });
afterAll(async () => { await api.app.close(); await pool.end(); });
const at = (iso: string) => api.setNow(new Date(`${iso}T17:00:00Z`));

async function world(opening = '100.00') {
  at('2026-10-12');
  const u = await api.newUser();
  const acc = await createAccount(api, u.token, 'BCP', opening, 'bank', '2026-08-01');
  return { t: u.token, id: u.id, acc };
}
type W = Awaited<ReturnType<typeof world>>;
const ok = (r: { status: number; body: any }, status = 201) => { expect(r.status, JSON.stringify(r.body)).toBe(status); return r.body; };
const balance = async (w: W, id = w.acc.id) => (await api.get(w.t, `/accounts/${id}`)).body.balance as string;
/** Meta con dinero ya reservado en la cuenta. */
async function goalWith(w: W, amount: string, name = 'Viaje') {
  const g = ok(await api.post(w.t, '/goals', { name, targetAmount: '1000.00' }));
  ok(await api.post(w.t, `/goals/${g.id}/reserve`, { accountId: w.acc.id, amount }), 200);
  return g.id as string;
}
const saved = async (w: W, goalId: string) => (await api.get(w.t, `/goals/${goalId}`)).body.saved as string;
const code = (r: { body: any }) => r.body?.error?.code;

describe('Cuentas por cobrar (D-82, D-87, D-90)', () => {
  const create = async (w: W, body: Record<string, unknown> = {}) => ok(await api.post(w.t, '/receivables', { counterpartyName: 'Beto', concept: 'Diseño', amount: '100.00', ...body }));

  it('crear no mueve dinero; cobro parcial y total; no se cobra de más ni en una tarjeta', async () => {
    const w = await world('200.00');
    const r = await create(w, { dueDate: '2026-10-20', remindDaysBefore: 2 });
    expect(r).toMatchObject({ status: 'open', pending: '100.00', paid: '0.00', dueDate: '2026-10-20', remindDaysBefore: 2 });
    expect(await balance(w)).toBe('200.00');
    const p1 = ok(await api.post(w.t, `/receivables/${r.id}/collect`, { accountId: w.acc.id, amount: '40.00' }));
    expect(p1.receivable).toMatchObject({ status: 'open', pending: '60.00' });
    expect(code(await api.post(w.t, `/receivables/${r.id}/collect`, { accountId: w.acc.id, amount: '60.01' }))).toBe('AMOUNT_EXCEEDS_PENDING');
    const card = await createAccount(api, w.t, 'Visa', '-10.00', 'credit', '2026-08-01');
    expect(code(await api.post(w.t, `/receivables/${r.id}/collect`, { accountId: card.id }))).toBe('INVALID_ACCOUNT_TYPE');
    ok(await api.post(w.t, `/receivables/${r.id}/collect`, { accountId: w.acc.id }));
    expect((await api.get(w.t, `/receivables/${r.id}`)).body).toMatchObject({ status: 'paid', pending: '0.00' });
    expect(await balance(w)).toBe('300.00');
    expect(code(await api.post(w.t, `/receivables/${r.id}/collect`, { accountId: w.acc.id }))).toBe('RECEIVABLE_CLOSED');
    expect((await api.get(w.t, '/receivables?status=paid')).body.items.map((x: any) => x.id)).toEqual([r.id]);
  });

  it('se edita la fecha y el recordatorio; quitar la fecha quita el recordatorio; anular exige no tener cobros', async () => {
    const w = await world();
    const r = await create(w);
    const patch = (body: unknown) => api.call({ method: 'PATCH', url: `/v1/receivables/${r.id}`, token: w.t, body });
    expect((await patch({ dueDate: '2026-11-01', remindDaysBefore: 3 })).body).toMatchObject({ dueDate: '2026-11-01', remindDaysBefore: 3 });
    expect((await patch({ dueDate: '2026-10-01' })).status).toBe(422); // anterior a la fecha registrada
    expect((await patch({ dueDate: null })).body).toMatchObject({ dueDate: null, remindDaysBefore: null });
    const p = ok(await api.post(w.t, `/receivables/${r.id}/collect`, { accountId: w.acc.id, amount: '10.00' }));
    expect(code(await api.post(w.t, `/receivables/${r.id}/cancel`, { reason: 'error' }))).toBe('RECEIVABLE_HAS_PAYMENTS');
    ok(await api.post(w.t, `/receivable-payments/${p.paymentId}/reverse`, { reason: 'error' }), 200);
    expect((await api.post(w.t, `/receivables/${r.id}/cancel`, { reason: 'error' })).body).toMatchObject({ status: 'cancelled', cancelReason: 'error' });
  });

  it('el ingreso del cobro no se revierte ni se corrige desde Movimientos: indica de qué cuenta por cobrar viene', async () => {
    const w = await world('200.00');
    const r = await create(w);
    const c = ok(await api.post(w.t, `/receivables/${r.id}/collect`, { accountId: w.acc.id }));
    expect((await api.get(w.t, `/operations/${c.operationId}`)).body.links).toMatchObject({ receivablePaymentId: c.paymentId, receivableId: r.id });
    const rev = await api.post(w.t, `/operations/${c.operationId}/reverse`, { reason: 'x' });
    expect(code(rev)).toBe('OPERATION_LINKED');
    expect(rev.body.error.details.links.receivableId).toBe(r.id);
    expect(code(await api.post(w.t, `/operations/${c.operationId}/correct/preview`, { amount: '90.00' }))).toBe('OPERATION_LINKED');
    expect(await balance(w)).toBe('300.00');
    expect(ok(await api.post(w.t, `/receivable-payments/${c.paymentId}/reverse`, { reason: 'x' }), 200)).toMatchObject({ status: 'open', pending: '100.00' });
    expect(await balance(w)).toBe('200.00');
    expect(code(await api.post(w.t, `/receivable-payments/${c.paymentId}/reverse`, { reason: 'x' }))).toBe('PAYMENT_ALREADY_REVERSED');
  });

  it('un cobro que quedó bloqueado por el fallo anterior (ingreso ya revertido suelto) se puede reabrir', async () => {
    const w = await world('200.00');
    const r = await create(w);
    const c = ok(await api.post(w.t, `/receivables/${r.id}/collect`, { accountId: w.acc.id }));
    // Reproduce el estado heredado: la operación se revirtió sin tocar el cobro.
    await pool.query(`update financial_operation set status = 'reversed' where id = $1`, [c.operationId]);
    expect(ok(await api.post(w.t, `/receivable-payments/${c.paymentId}/reverse`, { reason: 'reparar' }), 200)).toMatchObject({ status: 'open', pending: '100.00' });
    expect((await pool.query(`select count(*)::int as n from financial_operation where reversal_of_id = $1`, [c.operationId])).rows[0].n).toBe(0); // no se revierte dos veces
  });

  it('cuentan en la deuda del contacto, su mensaje y el resumen; quien no es contacto cuenta en el resumen', async () => {
    const w = await world();
    const k = await createContact(api, w.t, 'Beto');
    expect((await api.get(w.t, `/contacts/${k.id}/statement`)).body.shareText).toContain('estás al día');
    const r = await create(w, { contactId: k.id, counterpartyName: undefined, amount: '80.00', dueDate: '2026-10-14' });
    await create(w, { counterpartyName: 'Luis', amount: '20.00' });
    at('2026-10-15');
    expect((await api.get(w.t, `/contacts/${k.id}`)).body.totals).toMatchObject({ pending: '80.00', overdue: '80.00', receivables: '80.00' });
    const st = (await api.get(w.t, `/contacts/${k.id}/statement`)).body;
    expect(st.shareText).toBe('Hola Beto, este es tu estado de cuenta:\n• Diseño: S/ 80.00 (venció el 14 oct)\nTotal pendiente: S/ 80.00');
    expect(st.receivables.map((x: any) => x.id)).toEqual([r.id]);
    expect((await api.get(w.t, '/summary')).body.receivable).toMatchObject({ pending: '100.00', overdue: '80.00', debtors: 2, receivables: '100.00' });
    ok(await api.post(w.t, `/receivables/${r.id}/collect`, { accountId: w.acc.id }));
    expect((await api.get(w.t, `/contacts/${k.id}`)).body.totals).toMatchObject({ pending: '0.00', overdue: '0.00', receivables: '0.00' });
  });

  it('suma con la deuda de servicios sin contar dos veces a la misma persona', async () => {
    const w = await world();
    const k = await createContact(api, w.t, 'Ana');
    const s = await createService(api, w.t);
    ok(await joinSeat(api, w.t, s.id, k.id, { quota: '15.00', joinDate: '2026-10-07' }));
    await create(w, { contactId: k.id, counterpartyName: undefined, amount: '80.00' });
    expect((await api.get(w.t, `/contacts/${k.id}`)).body.totals).toMatchObject({ pending: '95.00', receivables: '80.00' });
    expect((await api.get(w.t, '/summary')).body.receivable).toMatchObject({ pending: '95.00', debtors: 1, receivables: '80.00' });
  });

  it('un contacto o una categoría con cuentas por cobrar no se elimina y dice por qué; archivar el contacto avisa de la deuda', async () => {
    const w = await world();
    const k = await createContact(api, w.t, 'Beto');
    const cat = ok(await api.post(w.t, '/categories', { name: 'Trabajos', kind: 'income' }));
    await create(w, { contactId: k.id, counterpartyName: undefined, categoryId: cat.id });
    const dk = await api.post(w.t, `/contacts/${k.id}/delete`);
    expect(dk.status).toBe(409);
    expect(dk.body.error).toMatchObject({ code: 'CONTACT_IN_USE', details: { usage: { 'cuentas por cobrar': 1 } } });
    const dc = await api.post(w.t, `/categories/${cat.id}/delete`);
    expect(dc.status).toBe(409);
    expect(dc.body.error.details.usage).toEqual({ 'cuentas por cobrar': 1 });
    expect((await api.post(w.t, `/contacts/${k.id}/archive`)).body.warnings).toEqual(['CONTACT_HAS_PENDING_DEBT']);
  });
});

describe('Toda salida de dinero respeta lo reservado para metas (RN-GO04, D-89)', () => {
  /** 100 en la cuenta con 80 reservados: sacar 50 usa 30 de lo reservado. */
  async function check(w: W, goalId: string, send: (extra: Record<string, unknown>) => Promise<{ status: number; body: any }>, status: number) {
    const no = await send({});
    expect(code(no), JSON.stringify(no.body)).toBe('GOAL_RESERVE_CONFLICT');
    expect(no.body.error.details).toEqual({ accountId: w.acc.id, eaten: '30.00', goals: [{ goalId, name: 'Viaje', reserved: '80.00' }], negativeBalance: null });
    expect(await balance(w)).toBe('100.00'); // nada se registró
    expect(code(await send({ goalDeductions: [{ goalId, amount: '10.00' }] }))).toBe('GOAL_DEDUCTION_INSUFFICIENT');
    const yes = ok(await send({ goalDeductions: [{ goalId, amount: '30.00' }] }), status);
    expect(await balance(w)).toBe('50.00');
    expect(await saved(w, goalId)).toBe('50.00');
    return yes;
  }

  it('pago al proveedor: pregunta, descuenta de la meta y al revertir lo devuelve', async () => {
    const w = await world();
    const s = await createService(api, w.t);
    const g = await goalWith(w, '80.00');
    const p = await check(w, g, (x) => api.post(w.t, `/billing-cycles/${s.currentCycle.id}/supplier-payment`, { accountId: w.acc.id, amount: '50.00', ...x }), 201);
    ok(await api.post(w.t, `/supplier-payments/${p.supplierPayment.id}/reverse`, { reason: 'x' }), 200);
    expect(await saved(w, g)).toBe('80.00');
  });

  it('préstamo otorgado', async () => {
    const w = await world();
    const k = await createContact(api, w.t, 'Ana');
    const g = await goalWith(w, '80.00');
    const body = { direction: 'lent', contactId: k.id, principal: '50.00', accountId: w.acc.id, interest: { mode: 'none' }, repayment: { kind: 'open' } };
    const pv = ok(await api.post(w.t, '/loans/preview', body), 200);
    await check(w, g, (x) => api.post(w.t, '/loans', { ...body, ...x, previewToken: pv.previewToken }), 201);
  });

  it('pago y cancelación de un préstamo recibido; cobrar uno otorgado no pregunta', async () => {
    for (const how of ['payments', 'payoff'] as const) {
      const w = await world();
      const body = { direction: 'borrowed', counterpartyName: 'Tía', principal: '50.00', interest: { mode: 'none' }, repayment: { kind: 'open' } };
      const loan = ok(await api.post(w.t, '/loans', { ...body, previewToken: ok(await api.post(w.t, '/loans/preview', body), 200).previewToken }));
      const g = await goalWith(w, '80.00');
      const pay = how === 'payments' ? { accountId: w.acc.id, amount: '50.00' } : { accountId: w.acc.id };
      const pv = ok(await api.post(w.t, `/loans/${loan.id}/${how}/preview`, pay), 200);
      await check(w, g, (x) => api.post(w.t, `/loans/${loan.id}/${how}`, { ...pay, ...x, previewToken: pv.previewToken }), 201);
    }
    const w = await world();
    const k = await createContact(api, w.t, 'Ana');
    const body = { direction: 'lent', contactId: k.id, principal: '50.00', interest: { mode: 'none' }, repayment: { kind: 'open' } };
    const loan = ok(await api.post(w.t, '/loans', { ...body, previewToken: ok(await api.post(w.t, '/loans/preview', body), 200).previewToken }));
    await goalWith(w, '100.00');
    const pv = ok(await api.post(w.t, `/loans/${loan.id}/payments/preview`, { accountId: w.acc.id, amount: '50.00' }), 200);
    ok(await api.post(w.t, `/loans/${loan.id}/payments`, { accountId: w.acc.id, amount: '50.00', previewToken: pv.previewToken }));
  });

  it('devolución a un contacto; aceptar el faltante no toca la meta', async () => {
    const w = await world('50.00');
    const k = await createContact(api, w.t, 'Ana');
    const rb = { contactId: k.id, accountId: w.acc.id, amount: '50.00', allocations: [] };
    const rc = ok(await api.post(w.t, '/receipts', { ...rb, previewToken: ok(await api.post(w.t, '/receipts/preview', rb), 200).previewToken }));
    const g = await goalWith(w, '80.00');
    const rf = ok(await api.post(w.t, '/refunds', { receiptId: rc.receipt.id, amount: '50.00', reason: 'sobra' }));
    const p = await check(w, g, (x) => api.post(w.t, `/refunds/${rf.id}/pay`, { accountId: w.acc.id, ...x }), 200);
    ok(await api.post(w.t, `/refunds/${p.id}/reverse`, { reason: 'x' }), 200);
    const rf2 = ok(await api.post(w.t, '/refunds', { receiptId: rc.receipt.id, amount: '50.00', reason: 'sobra' }));
    ok(await api.post(w.t, `/refunds/${rf2.id}/pay`, { accountId: w.acc.id, acceptReserveShortfall: true }), 200);
    expect(await saved(w, g)).toBe('80.00');
    expect((await api.get(w.t, '/goals/overview')).body.accounts[0]).toMatchObject({ overReserved: true });
  });
});

describe('Corregir un movimiento conserva su relación con las metas (D-89)', () => {
  const correct = async (w: W, id: string, body: Record<string, unknown>, extra: Record<string, unknown> = {}) => {
    const pv = ok(await api.post(w.t, `/operations/${id}/correct/preview`, body), 200);
    return { pv, res: await api.post(w.t, `/operations/${id}/correct`, { ...body, ...extra, reason: 'corrección', previewToken: pv.previewToken }) };
  };
  async function spent(amount: string, deduct: string) {
    const w = await world();
    const g = await goalWith(w, '80.00');
    const op = ok(await api.post(w.t, '/operations', { kind: 'expense', accountId: w.acc.id, amount, goalDeductions: [{ goalId: g, amount: deduct }] }));
    return { w, g, op };
  }

  it('cambiar la fecha mantiene el mismo descuento en la misma meta', async () => {
    const { w, g, op } = await spent('50.00', '30.00');
    expect(await saved(w, g)).toBe('50.00');
    const { pv, res } = await correct(w, op.id, { date: '2026-10-10' });
    expect(pv.goals).toEqual({ deductions: [{ goalId: g, amount: '30.00' }], transfer: null, decisionNeeded: null });
    ok(res);
    expect(await saved(w, g)).toBe('50.00');
    expect(await balance(w)).toBe('50.00');
  });

  it('si el nuevo importe usa más dinero reservado, avisa y no toca nada hasta que se decide', async () => {
    const { w, g, op } = await spent('50.00', '30.00');
    const { pv, res } = await correct(w, op.id, { amount: '51.00' });
    expect(pv.goals.decisionNeeded).toEqual({ accountId: w.acc.id, eaten: '31.00', goals: [{ goalId: g, name: 'Viaje', reserved: '80.00' }] });
    expect(code(res)).toBe('GOAL_RESERVE_CONFLICT');
    expect((await api.get(w.t, `/operations/${op.id}`)).body.status).toBe('confirmed');
    expect(await saved(w, g)).toBe('50.00');
    ok((await correct(w, op.id, { amount: '51.00' }, { goalDeductions: [{ goalId: g, amount: '31.00' }] })).res);
    expect(await saved(w, g)).toBe('49.00');
    expect(await balance(w)).toBe('49.00');
  });

  it('aceptar el faltante conserva el descuento anterior; bajar el importe no pregunta ni descuenta más que el gasto', async () => {
    const a = await spent('50.00', '30.00');
    ok((await correct(a.w, a.op.id, { amount: '60.00' }, { acceptReserveShortfall: true })).res);
    expect(await saved(a.w, a.g)).toBe('50.00');
    const b = await spent('50.00', '30.00');
    ok((await correct(b.w, b.op.id, { amount: '20.00' })).res);
    expect(await saved(b.w, b.g)).toBe('60.00');
  });

  it('si el gasto pasa a otra cuenta, lo descontado vuelve a la meta', async () => {
    const { w, g, op } = await spent('50.00', '30.00');
    const cash = await createAccount(api, w.t, 'Efectivo', '70.00', 'cash', '2026-08-01');
    ok((await correct(w, op.id, { accountId: cash.id })).res);
    expect(await saved(w, g)).toBe('80.00');
    expect(await balance(w)).toBe('100.00');
  });

  it('una transferencia vinculada a una meta sigue vinculada con el importe corregido', async () => {
    const w = await world();
    const sav = await createAccount(api, w.t, 'Ahorro', '0.00', 'savings', '2026-08-01');
    const g = ok(await api.post(w.t, '/goals', { name: 'Viaje', targetAmount: '1000.00' }));
    const tr = ok(await api.post(w.t, '/operations', { kind: 'transfer', accountId: w.acc.id, toAccountId: sav.id, amount: '40.00' }));
    ok(await api.post(w.t, `/goals/${g.id}/link-transfer`, { operationId: tr.id }), 200);
    ok(await api.post(w.t, `/goals/${g.id}/release`, { accountId: sav.id, amount: '10.00' }), 200);
    const { res } = await correct(w, tr.id, { amount: '50.00' });
    ok(res);
    expect(await saved(w, g.id)).toBe('40.00'); // 50 transferidos menos los 10 ya liberados
    // Revertirla después de liberar parte no deja la meta en negativo.
    ok(await api.post(w.t, `/operations/${res.body.operation.id}/reverse`, { reason: 'x' }));
    expect(await saved(w, g.id)).toBe('0.00');
  });
});

describe('Un préstamo sin fecha pagado por completo deja de generar interés (D-88)', () => {
  it.each([['fijo', { mode: 'fixed', amount: '10.00' }], ['porcentaje sobre el original', { mode: 'percent', ratePercent: '5', base: 'original' }]])('%s: se cierra; al revertir el pago se reabre y se recalcula', async (_n, interest) => {
    const w = await world('500.00');
    const k = await createContact(api, w.t, 'Ana');
    const body = { direction: 'lent', contactId: k.id, principal: '100.00', openedOn: '2026-10-12', accountId: w.acc.id, interest, repayment: { kind: 'open' } };
    const loan = ok(await api.post(w.t, '/loans', { ...body, previewToken: ok(await api.post(w.t, '/loans/preview', body), 200).previewToken }));
    const pay = { accountId: w.acc.id, amount: '100.00' };
    const p = ok(await api.post(w.t, `/loans/${loan.id}/payments`, { ...pay, previewToken: ok(await api.post(w.t, `/loans/${loan.id}/payments/preview`, pay), 200).previewToken }));
    expect(p.loan).toMatchObject({ status: 'closed', closedReason: 'Pagado', pending: '0.00' });
    at('2027-01-15');
    expect((await api.get(w.t, `/loans/${loan.id}`)).body).toMatchObject({ status: 'closed', pending: '0.00' });
    expect(code(await api.post(w.t, `/loans/${loan.id}/payments/preview`, pay))).toBe('LOAN_NOT_OPEN');
    const back = ok(await api.post(w.t, `/loan-payments/${p.paymentId}/reverse`, { reason: 'no llegó' }), 200);
    expect(back.status).toBe('open');
    expect(back.totals).toMatchObject({ principalPending: '100.00', interestPending: interest.mode === 'fixed' ? '30.00' : '15.00' });
  });

  it('uno que ya estaba en cero pero seguía abierto (dato anterior) se cierra al consultarlo, sin interés nuevo', async () => {
    const w = await world('500.00');
    const k = await createContact(api, w.t, 'Ana');
    const body = { direction: 'lent', contactId: k.id, principal: '100.00', interest: { mode: 'fixed', amount: '10.00' }, repayment: { kind: 'open' } };
    const loan = ok(await api.post(w.t, '/loans', { ...body, previewToken: ok(await api.post(w.t, '/loans/preview', body), 200).previewToken }));
    const pay = { accountId: w.acc.id, amount: '100.00' };
    ok(await api.post(w.t, `/loans/${loan.id}/payments`, { ...pay, previewToken: ok(await api.post(w.t, `/loans/${loan.id}/payments/preview`, pay), 200).previewToken }));
    await pool.query(`update loan set status = 'open', closed_reason = null where id = $1`, [loan.id]);
    at('2027-01-15');
    expect((await api.get(w.t, `/loans/${loan.id}`)).body).toMatchObject({ status: 'closed', pending: '0.00' });
    expect((await pool.query(`select status from loan where id = $1`, [loan.id])).rows[0].status).toBe('closed');
  });
});

describe('Cuentas con dinero reservado (D-91)', () => {
  it('no se archivan ni se eliminan hasta liberar la meta; con solo saldo se permite y se avisa', async () => {
    const w = await world();
    const g = await goalWith(w, '80.00');
    const pv = (await api.post(w.t, `/accounts/${w.acc.id}/delete/preview`)).body;
    expect(pv).toMatchObject({ canDelete: false, warnings: ['ACCOUNT_HAS_BALANCE'], reserves: [{ goalId: g, name: 'Viaje', reserved: '80.00' }] });
    for (const r of [await api.post(w.t, `/accounts/${w.acc.id}/archive`), await api.post(w.t, `/accounts/${w.acc.id}/delete`, { force: true })]) {
      expect(r.status).toBe(422);
      expect(r.body.error).toMatchObject({ code: 'ACCOUNT_HAS_RESERVES', details: { goals: [{ goalId: g, reserved: '80.00' }] } });
    }
    ok(await api.post(w.t, `/goals/${g}/release`, { accountId: w.acc.id, amount: '80.00' }), 200);
    expect((await api.post(w.t, `/accounts/${w.acc.id}/delete/preview`)).body).toMatchObject({ canDelete: true, reserves: [] });
    ok(await api.post(w.t, `/accounts/${w.acc.id}/delete`, { force: true }), 200);
  });

  it('lo reservado por una meta archivada no bloquea, pero se libera al eliminar la cuenta', async () => {
    const w = await world();
    const g = await goalWith(w, '80.00');
    ok(await api.post(w.t, `/goals/${g}/archive`), 200);
    ok(await api.post(w.t, `/accounts/${w.acc.id}/delete`, { force: true }), 200);
    expect(ok(await api.post(w.t, `/goals/${g}/restore`), 200)).toMatchObject({ saved: '0.00', accounts: [] });
  });
});

describe('Eliminar y restaurar servicios (D-92, D-93)', () => {
  it('la vista previa dice cuánto queda como saldo a favor de cada contacto, y eso es lo que queda', async () => {
    const w = await world('200.00');
    const k = await createContact(api, w.t, 'Ana');
    const s = await createService(api, w.t);
    const seat = ok(await joinSeat(api, w.t, s.id, k.id, { quota: '15.00', joinDate: '2026-10-07' }));
    const rb = { contactId: k.id, accountId: w.acc.id, amount: '15.00', allocations: [{ obligationId: seat.charges[0].obligationId, amount: '15.00' }] };
    ok(await api.post(w.t, '/receipts', { ...rb, previewToken: ok(await api.post(w.t, '/receipts/preview', rb), 200).previewToken }));
    const pv = (await api.post(w.t, `/subscriptions/${s.id}/delete/preview`)).body;
    expect(pv).toMatchObject({ totalCreditToContacts: '15.00', creditToContacts: [{ contactId: k.id, contactName: 'Ana', amount: '15.00' }] });
    ok(await api.post(w.t, `/subscriptions/${s.id}/delete`, { force: true }), 200);
    expect((await api.get(w.t, `/contacts/${k.id}`)).body.totals.creditFree).toBe('15.00');
  });

  const personal = (w: W) => createService(api, w.t, { mode: 'personal', capacity: 1 });
  const cycles = async (w: W, id: string) => ((await api.get(w.t, `/subscriptions/${id}/cycles`)).body.items as any[]).map((c) => [c.startDate, c.endDate]).reverse();

  it('restaurar meses después no crea los ciclos del tiempo archivado: continúa desde hoy', async () => {
    const w = await world();
    const s = await personal(w);
    expect(await cycles(w, s.id)).toEqual([['2026-10-07', '2026-11-07'], ['2026-11-07', '2026-12-07']]);
    ok(await api.post(w.t, `/subscriptions/${s.id}/archive`), 200);
    at('2027-04-10');
    const r = ok(await api.post(w.t, `/subscriptions/${s.id}/restore`), 200);
    expect(r).toMatchObject({ status: 'active', currentCycle: { startDate: '2027-04-10', endDate: '2027-05-10' } });
    // El último ciclo se extiende hasta hoy sin costo, igual que al reactivar tras una suspensión.
    expect(await cycles(w, s.id)).toEqual([['2026-10-07', '2027-04-10'], ['2027-04-10', '2027-05-10'], ['2027-05-10', '2027-06-10']]);
  });

  it('restaurar dentro del mismo ciclo lo deja como estaba', async () => {
    const w = await world();
    const s = await personal(w);
    const before = await cycles(w, s.id);
    ok(await api.post(w.t, `/subscriptions/${s.id}/archive`), 200);
    at('2026-10-30');
    ok(await api.post(w.t, `/subscriptions/${s.id}/restore`), 200);
    expect(await cycles(w, s.id)).toEqual(before);
  });

  it('un cambio de precio programado sigue vigente al restaurar', async () => {
    const w = await world();
    const s = await personal(w);
    const body = { newPrice: '50.00', effectiveFrom: '2026-11-07', mode: 'per_renewal', reason: 'sube' };
    const pv = ok(await api.post(w.t, `/subscriptions/${s.id}/price-change/preview`, body), 200);
    const ap = await api.post(w.t, `/subscriptions/${s.id}/price-change`, { ...body, previewToken: pv.previewToken });
    expect([200, 201], JSON.stringify(ap.body)).toContain(ap.status);
    ok(await api.post(w.t, `/subscriptions/${s.id}/archive`), 200);
    at('2027-02-20');
    expect(ok(await api.post(w.t, `/subscriptions/${s.id}/restore`), 200)).toMatchObject({ terms: { announcedPrice: '50.00' }, currentCycle: { startDate: '2027-02-20', announcedPrice: '50.00' } });
  });

  it('con ciclos adelantados y un cambio de precio más lejano también se restaura', async () => {
    const w = await world();
    const s = await personal(w);
    ok(await api.post(w.t, `/subscriptions/${s.id}/cycles/generate`, { ahead: 3 }), 200);
    const body = { newPrice: '50.00', effectiveFrom: '2026-12-07', mode: 'per_renewal', reason: 'sube' };
    const pv = ok(await api.post(w.t, `/subscriptions/${s.id}/price-change/preview`, body), 200);
    await api.post(w.t, `/subscriptions/${s.id}/price-change`, { ...body, previewToken: pv.previewToken });
    ok(await api.post(w.t, `/subscriptions/${s.id}/archive`), 200);
    at('2027-06-20');
    expect(ok(await api.post(w.t, `/subscriptions/${s.id}/restore`), 200)).toMatchObject({ status: 'active', terms: { announcedPrice: '50.00' }, currentCycle: { startDate: '2027-06-20' } });
  });
});

describe('Entradas imposibles y trabajo diario', () => {
  it('importes enormes y caracteres nulos responden 422, no 500', async () => {
    const w = await world();
    const op = (over: Record<string, unknown>) => api.post(w.t, '/operations', { kind: 'expense', accountId: w.acc.id, amount: '1.00', ...over });
    expect((await op({ amount: '1000000000000000' })).status).toBe(422);
    expect((await op({ amount: '999999999999.99', acceptNegativeBalance: true })).status).toBe(201); // el máximo que admite la base
    const nul = await op({ description: 'hola\u0000', acceptNegativeBalance: true });
    expect(nul.status).toBe(422);
    expect(code(nul)).toBe('VALIDATION_ERROR');
    expect((await api.post(w.t, '/goals', { name: 'x', targetAmount: '99999999999999.00' })).status).toBe(422);
  });

  it('purga las claves de idempotencia de más de 7 días y conserva las recientes', async () => {
    const w = await world();
    ok(await api.post(w.t, '/operations', { kind: 'expense', accountId: w.acc.id, amount: '1.00' }, { 'idempotency-key': 'clave-vieja-1' }));
    ok(await api.post(w.t, '/operations', { kind: 'expense', accountId: w.acc.id, amount: '1.00' }, { 'idempotency-key': 'clave-nueva-1' }));
    await pool.query(`update idempotency_record set created_at = $2 where owner_id = $1 and key = 'clave-vieja-1'`, [w.id, '2026-10-04T00:00:00Z']);
    const job = await api.call({ method: 'POST', url: '/jobs/daily', headers: { 'x-cron-secret': CRON } });
    expect(job.status).toBe(200);
    expect(job.body).toMatchObject({ originalsPurgeFailed: 0 });
    expect(job.body.idempotencyPurged).toBeGreaterThanOrEqual(1);
    const left = (await pool.query(`select key from idempotency_record where owner_id = $1 and key like 'clave-%'`, [w.id])).rows.map((r) => r.key);
    expect(left).toEqual(['clave-nueva-1']);
  });
});

describe('Endpoints que no tenían prueba', () => {
  it('categorías: reordenar y sugerir por nombre sin IA', async () => {
    const w = await world();
    const mk = async (name: string) => ok(await api.post(w.t, '/categories', { name, kind: 'expense' })).id as string;
    const a = await mk('Farmacia'), b = await mk('Mascotas');
    const items = (await api.post(w.t, '/categories/reorder', { ids: [b, a] })).body.items as any[];
    const pos = (id: string) => items.findIndex((c) => c.id === id);
    expect(pos(b)).toBeGreaterThanOrEqual(0);
    expect(pos(b)).toBeLessThan(pos(a));
    const s = (await api.post(w.t, '/categories/suggest', { text: 'farmacia', direction: 'expense', useAi: false })).body;
    expect(s.suggestions[0]).toMatchObject({ categoryId: a });
  });

  it('reglas de clasificación: editar, archivar (deja de aplicarse) y restaurar', async () => {
    const w = await world();
    const cat = ok(await api.post(w.t, '/categories', { name: 'Transporte X', kind: 'expense' }));
    const rule = ok(await api.post(w.t, '/classification-rules', { name: 'Taxi', textContains: 'taxi', categoryId: cat.id, action: 'assign', priority: 1 }));
    const spend = async () => ok(await api.post(w.t, '/operations', { kind: 'expense', accountId: w.acc.id, amount: '1.00', description: 'pago yego' })).category?.id ?? null;
    expect(await spend()).toBeNull();
    const ed = await api.patch(w.t, `/classification-rules/${rule.id}`, { textContains: 'yego' }, rule.version);
    expect(ed.status, JSON.stringify(ed.body)).toBe(200);
    expect((await api.patch(w.t, `/classification-rules/${rule.id}`, { textContains: 'otro' }, rule.version)).status).toBe(409);
    expect(await spend()).toBe(cat.id);
    ok(await api.post(w.t, `/classification-rules/${rule.id}/archive`), 200);
    expect(await spend()).toBeNull();
    ok(await api.post(w.t, `/classification-rules/${rule.id}/restore`), 200);
    expect(await spend()).toBe(cat.id);
  });

  it('captura: archivar una regla por remitente y revocar la dirección de recepción', async () => {
    const w = await world();
    const r = ok(await api.post(w.t, '/capture/sender-rules', { sender: 'avisos@banco.pe', accountId: w.acc.id }));
    ok(await api.post(w.t, `/capture/sender-rules/${r.id}/archive`), 200);
    expect((await api.get(w.t, '/capture/sender-rules')).body.items.filter((x: any) => x.id === r.id && x.status === 'active')).toEqual([]);
    const before = (await api.get(w.t, '/capture/inbox-address')).body.address as string;
    ok(await api.post(w.t, '/capture/inbox-address/revoke'), 200);
    expect((await pool.query(`select status from inbox_address where owner_id = $1`, [w.id])).rows.map((x) => x.status)).not.toContain('active');
    expect((await api.get(w.t, '/capture/inbox-address')).body.address).not.toBe(before);
  });

  it('presupuestos: restaurar uno archivado', async () => {
    const w = await world();
    const b = ok(await api.post(w.t, '/budgets', { name: 'General', period: 'monthly', limit: '100.00' }));
    ok(await api.post(w.t, `/budgets/${b.id}/archive`), 200);
    expect((await api.get(w.t, '/budgets')).body.items).toEqual([]);
    expect(ok(await api.post(w.t, `/budgets/${b.id}/restore`), 200)).toMatchObject({ id: b.id, status: 'active' });
  });
});

describe('Avisar siempre antes de dejar una cuenta en negativo (D-94)', () => {
  const NEG = 'NEGATIVE_BALANCE';

  it('gasto y transferencia: no registra nada hasta aceptarlo; justo en cero no avisa', async () => {
    const w = await world();
    const other = await createAccount(api, w.t, 'Yape', '0.00', 'wallet', '2026-08-01');
    const send = (body: Record<string, unknown>) => api.post(w.t, '/operations', { kind: 'expense', accountId: w.acc.id, ...body });
    const no = await send({ amount: '100.01' });
    expect(no.status).toBe(422);
    expect(no.body.error).toMatchObject({ code: NEG, details: { accountId: w.acc.id, accountName: 'BCP', balance: '100.00', balanceAfter: '-0.01' } });
    expect(code(await send({ kind: 'transfer', toAccountId: other.id, amount: '150.00' }))).toBe(NEG);
    expect(await balance(w)).toBe('100.00');
    ok(await send({ amount: '100.00' }));
    expect(await balance(w)).toBe('0.00');
    expect(code(await send({ amount: '1.00' }))).toBe(NEG);
    ok(await send({ amount: '1.00', acceptNegativeBalance: true }));
    expect(await balance(w)).toBe('-1.00');
    expect(code(await send({ amount: '1.00' }))).toBe(NEG); // ya en negativo: también avisa
    ok(await send({ kind: 'income', amount: '0.50' })); // un ingreso nunca pregunta
  });

  it('una tarjeta de crédito no avisa: su negativo es deuda normal', async () => {
    const w = await world();
    const card = await createAccount(api, w.t, 'Visa', '-10.00', 'credit', '2026-08-01');
    ok(await api.post(w.t, '/operations', { kind: 'expense', accountId: card.id, amount: '500.00' }));
    expect(await balance(w, card.id)).toBe('-510.00');
  });

  it('si además usa dinero de una meta, el primer aviso trae las dos cosas y hacen falta las dos respuestas', async () => {
    const w = await world();
    const g = await goalWith(w, '80.00');
    const send = (x: Record<string, unknown>) => api.post(w.t, '/operations', { kind: 'expense', accountId: w.acc.id, amount: '130.00', ...x });
    const no = await send({});
    expect(code(no)).toBe('GOAL_RESERVE_CONFLICT');
    expect(no.body.error.details).toMatchObject({ eaten: '80.00', negativeBalance: { balance: '100.00', balanceAfter: '-30.00' } });
    const goalDeductions = [{ goalId: g, amount: '80.00' }];
    expect(code(await send({ goalDeductions }))).toBe(NEG);
    expect(code(await send({ acceptNegativeBalance: true }))).toBe('GOAL_RESERVE_CONFLICT');
    ok(await send({ goalDeductions, acceptNegativeBalance: true }));
    expect(await balance(w)).toBe('-30.00');
    expect(await saved(w, g)).toBe('0.00');
  });

  it('proveedor, préstamo otorgado, pago de préstamo, devolución y recurrente', async () => {
    const w = await world('0.00');
    const both = async (send: (x: Record<string, unknown>) => Promise<{ status: number; body: any }>, status = 201) => {
      expect(code(await send({}))).toBe(NEG);
      return ok(await send({ acceptNegativeBalance: true }), status);
    };
    const s = await createService(api, w.t);
    await both((x) => api.post(w.t, `/billing-cycles/${s.currentCycle.id}/supplier-payment`, { accountId: w.acc.id, amount: '45.00', ...x }));

    const k = await createContact(api, w.t, 'Ana');
    const lent = { direction: 'lent', contactId: k.id, principal: '50.00', accountId: w.acc.id, interest: { mode: 'none' }, repayment: { kind: 'open' } };
    const lp = ok(await api.post(w.t, '/loans/preview', lent), 200);
    await both((x) => api.post(w.t, '/loans', { ...lent, ...x, previewToken: lp.previewToken }));

    const owed = { direction: 'borrowed', counterpartyName: 'Tía', principal: '50.00', interest: { mode: 'none' }, repayment: { kind: 'open' } };
    const loan = ok(await api.post(w.t, '/loans', { ...owed, previewToken: ok(await api.post(w.t, '/loans/preview', owed), 200).previewToken }));
    const pay = { accountId: w.acc.id, amount: '20.00' };
    const pp = ok(await api.post(w.t, `/loans/${loan.id}/payments/preview`, pay), 200);
    await both((x) => api.post(w.t, `/loans/${loan.id}/payments`, { ...pay, ...x, previewToken: pp.previewToken }));
    const po = ok(await api.post(w.t, `/loans/${loan.id}/payoff/preview`, { accountId: w.acc.id }), 200);
    await both((x) => api.post(w.t, `/loans/${loan.id}/payoff`, { accountId: w.acc.id, ...x, previewToken: po.previewToken }));

    const rb = { contactId: k.id, accountId: w.acc.id, amount: '10.00', allocations: [] };
    const rc = ok(await api.post(w.t, '/receipts', { ...rb, previewToken: ok(await api.post(w.t, '/receipts/preview', rb), 200).previewToken }));
    const rf = ok(await api.post(w.t, '/refunds', { receiptId: rc.receipt.id, amount: '10.00', reason: 'sobra' }));
    await both((x) => api.post(w.t, `/refunds/${rf.id}/pay`, { accountId: w.acc.id, ...x }), 200);
    expect(await balance(w)).toBe('-145.00'); // −45 −50 −50 +10 −10
  });

  it('corregir: avisa si empeora el saldo, también al bajar un ingreso; no molesta si lo mejora', async () => {
    const w = await world('0.00');
    const correct = async (id: string, body: Record<string, unknown>, extra: Record<string, unknown> = {}) => {
      const pv = ok(await api.post(w.t, `/operations/${id}/correct/preview`, body), 200);
      return { pv, res: await api.post(w.t, `/operations/${id}/correct`, { ...body, ...extra, reason: 'corrección', previewToken: pv.previewToken }) };
    };
    const inc = ok(await api.post(w.t, '/operations', { kind: 'income', accountId: w.acc.id, amount: '100.00' }));
    const exp = ok(await api.post(w.t, '/operations', { kind: 'expense', accountId: w.acc.id, amount: '90.00' }));
    const low = await correct(inc.id, { amount: '50.00' });
    expect(low.pv.negativeBalances).toEqual([{ accountId: w.acc.id, accountName: 'BCP', balance: '10.00', balanceAfter: '-40.00' }]);
    expect(code(low.res)).toBe(NEG);
    expect(await balance(w)).toBe('10.00');
    ok((await correct(inc.id, { amount: '50.00' }, { acceptNegativeBalance: true })).res);
    expect(await balance(w)).toBe('-40.00');
    const better = await correct(exp.id, { amount: '70.00' });
    expect(better.pv.negativeBalances).toEqual([]);
    ok(better.res);
    expect(await balance(w)).toBe('-20.00');
  });
});

describe('«Hoy» es el del usuario (D-95)', () => {
  it('la zona del perfil decide la fecha; una zona inventada se rechaza', async () => {
    const w = await world();
    const me = (await api.get(w.t, '/me')).body;
    expect(me.timezone).toBe('America/Lima');
    expect((await api.patch(w.t, '/me', { timezone: 'Marte/Olimpo' }, me.version)).status).toBe(422);
    api.setNow(new Date('2026-10-13T03:00:00Z')); // 12-oct 22:00 en Lima, 13-oct 05:00 en Madrid
    const spend = (date?: string) => api.post(w.t, '/operations', { kind: 'expense', accountId: w.acc.id, amount: '1.00', ...(date ? { date } : {}) });
    expect(ok(await spend()).occurredOn).toBe('2026-10-12');
    expect(code(await spend('2026-10-13'))).toBe('FUTURE_DATE_NOT_ALLOWED');
    expect(ok(await api.patch(w.t, '/me', { timezone: 'Europe/Madrid' }, me.version), 200).timezone).toBe('Europe/Madrid');
    expect(ok(await spend()).occurredOn).toBe('2026-10-13');
    expect((await api.get(w.t, '/dashboard')).body.asOf).toBe('2026-10-13');
  });
});
