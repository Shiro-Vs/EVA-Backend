import { afterAll, describe, expect, it } from 'vitest';
import { makeApi, type Res } from '../helpers/api.js';
import { pool } from '../helpers/db.js';
import { createAccount, createContact, createService, joinSeat } from '../helpers/scenarios.js';

const api = makeApi();
afterAll(async () => { await api.app.close(); await pool.end(); });
const at = (iso: string) => api.setNow(new Date(`${iso}T17:00:00Z`));
const ok = (r: Res) => { expect([200, 201], JSON.stringify(r.body)).toContain(r.status); return r.body; };

/** Netflix de 45.00 que se renueva el 7 de cada mes; Ana paga 20.00. */
async function world() {
  at('2026-10-07');
  const u = await api.newUser();
  const t = u.token;
  const acc = await createAccount(api, t, 'BCP', '200.00');
  const svc = await createService(api, t);
  const ana = await createContact(api, t, 'Ana');
  const seat = ok(await joinSeat(api, t, svc.id, ana.id, { quota: '20.00' })) as any;
  return { t, acc, svc, ana, seat };
}
type W = Awaited<ReturnType<typeof world>>;
const charges = async (w: W) => (ok(await api.get(w.t, `/seats/${w.seat.id}`)).charges as any[]).slice().sort((a, b) => a.cycle.start.localeCompare(b.cycle.start));
const starts = async (w: W) => (await charges(w)).map((c) => c.cycle.start);
const totals = async (w: W) => ok(await api.get(w.t, `/contacts/${w.ana.id}`)).totals;
async function pay(w: W, amount: string, allocations: Array<{ obligationId: string; amount: string }>, extra: Record<string, unknown> = {}) {
  const body = { contactId: w.ana.id, accountId: w.acc.id, amount, allocations, ...extra };
  const pv = ok(await api.post(w.t, '/receipts/preview', body));
  return ok(await api.post(w.t, '/receipts', { ...body, previewToken: pv.previewToken }));
}
async function calendar(w: W, body: Record<string, unknown>) {
  const pv = await api.post(w.t, `/subscriptions/${w.svc.id}/calendar-changes/preview`, body);
  if (pv.status !== 200) return { pv, r: pv };
  return { pv, r: await api.post(w.t, `/subscriptions/${w.svc.id}/calendar-changes`, { ...body, previewToken: pv.body.previewToken }) };
}

describe('El cargo aparece 4 días antes de su ciclo (D-96)', () => {
  it('5 días antes no está; 4 días antes sí, vence el día que empieza y no está vencido hasta pasar esa fecha', async () => {
    const w = await world();
    at('2026-11-02');
    expect(await starts(w)).toEqual(['2026-10-07']);
    at('2026-11-03');
    const cs = await charges(w);
    expect(cs).toHaveLength(2);
    expect(cs[1]).toMatchObject({ cycle: { start: '2026-11-07' }, dueDate: '2026-11-07', net: '20.00', pending: '20.00', overdue: false });
    expect(await totals(w)).toMatchObject({ pending: '40.00', overdue: '20.00' }); // debe octubre; noviembre está por vencer
    at('2026-11-07');
    expect((await charges(w))[1]).toMatchObject({ overdue: false });
    expect(await starts(w)).toEqual(['2026-10-07', '2026-11-07']); // no se duplica al empezar
    at('2026-11-08');
    expect((await charges(w))[1]).toMatchObject({ overdue: true });
  });

  it('se puede cobrar por adelantado, y una baja antes de empezar devuelve ese dinero', async () => {
    const w = await world();
    await pay(w, '20.00', [{ obligationId: (await charges(w))[0].obligationId, amount: '20.00' }]);
    at('2026-11-04');
    await pay(w, '20.00', [{ obligationId: (await charges(w))[1].obligationId, amount: '20.00' }]);
    const pv = ok(await api.post(w.t, `/seats/${w.seat.id}/exit/preview`, {}));
    expect(pv.voidedCharges).toHaveLength(1);
    expect(pv.refunds.total).toBe('20.00');
    expect(pv.loan).toBeNull();
  });

  it('lo reservado para el próximo cargo va al que ya apareció', async () => {
    const w = await world();
    at('2026-11-04');
    const [oct] = await charges(w);
    await pay(w, '35.00', [{ obligationId: oct.obligationId, amount: '20.00' }]); // sobran 15.00, reservados por defecto
    expect((await charges(w))[1]).toMatchObject({ applied: '15.00', pending: '5.00' });
    expect(await totals(w)).toMatchObject({ pending: '5.00', creditReserved: '0.00', creditFree: '0.00' });
  });
});

describe('Mover una reserva', () => {
  it('a un servicio cuyo próximo cargo ya apareció, se aplica en el momento', async () => {
    const w = await world();
    const spotify = await createService(api, w.t, { name: 'Spotify' });
    ok(await joinSeat(api, w.t, spotify.id, w.ana.id, { quota: '12.00' }));
    await pay(w, '65.00', [{ obligationId: (await charges(w))[0].obligationId, amount: '20.00' }]); // 45.00 reservados para Netflix
    at('2026-11-04');
    const credit = async () => ok(await api.get(w.t, `/contacts/${w.ana.id}/credit`)).reservations;
    const [r] = await credit();
    expect(r).toMatchObject({ subscriptionId: w.svc.id, amount: '25.00' }); // noviembre ya usó 20.00
    const mv = ok(await api.post(w.t, `/credit-reservations/${r.id}/move`, { subscriptionId: spotify.id }));
    expect(mv).toMatchObject({ amount: '13.00', status: 'active' }); // el cargo de Spotify de noviembre usó 12.00
    expect(await credit()).toEqual([expect.objectContaining({ subscriptionId: spotify.id, amount: '13.00' })]);
  });
});

describe('Un cargo adelantado sin cobrar no bloquea cambios del servicio', () => {
  it('suspender lo retira y devuelve la reserva', async () => {
    const w = await world();
    await pay(w, '30.00', [{ obligationId: (await charges(w))[0].obligationId, amount: '20.00' }]); // 10.00 reservados
    at('2026-11-04');
    expect((await charges(w))[1]).toMatchObject({ applied: '10.00', pending: '10.00' });
    const { pv, r } = await calendar(w, { kind: 'suspend', reason: 'pausa' });
    expect(pv.body.withdrawnCharges).toEqual([expect.objectContaining({ contactName: 'Ana', amount: '20.00', cycle: { start: '2026-11-07', end: '2026-12-07' } })]);
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect(await starts(w)).toEqual(['2026-10-07']);
    expect(await totals(w)).toMatchObject({ pending: '0.00', creditReserved: '10.00' });
    // Al reactivar vuelve a aparecer, con la reserva aplicada.
    at('2026-11-20');
    expect((await calendar(w, { kind: 'reactivate', renewalDate: '2026-11-22', reason: 'vuelve' })).r.status).toBe(201);
    expect((await charges(w))[1]).toMatchObject({ cycle: { start: '2026-11-22' }, applied: '10.00', pending: '10.00' });
  });

  it('si Ana ya lo pagó, no se suspende hasta deshacer el cobro', async () => {
    const w = await world();
    at('2026-11-04');
    await pay(w, '20.00', [{ obligationId: (await charges(w))[1].obligationId, amount: '20.00' }]);
    const { r } = await calendar(w, { kind: 'suspend', reason: 'pausa' });
    expect(r.body.error.code).toBe('CALENDAR_CHANGE_BLOCKED');
  });

  it('se suspende también tras una baja de los últimos días, que deja anulado el cargo siguiente', async () => {
    const w = await world();
    at('2026-11-04');
    const pv = ok(await api.post(w.t, `/seats/${w.seat.id}/exit/preview`, {}));
    ok(await api.post(w.t, `/seats/${w.seat.id}/exit`, { reason: 'se va', previewToken: pv.previewToken }));
    const { r } = await calendar(w, { kind: 'suspend', reason: 'pausa' });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
  });

  it('cambiar la frecuencia lo vuelve a emitir para el ciclo nuevo', async () => {
    const w = await world();
    at('2026-11-04');
    expect(await starts(w)).toHaveLength(2);
    const { r } = await calendar(w, { kind: 'change_interval', interval: { unit: 'year', count: 1 }, reason: 'anual' });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect((await charges(w))[1]).toMatchObject({ cycle: { start: '2026-11-07', end: '2027-11-07' }, net: '20.00', pending: '20.00' });
  });

  it('si la renovación se aleja, el cargo se retira y reaparece 4 días antes de la fecha nueva', async () => {
    const w = await world();
    at('2026-11-04');
    const { pv, r } = await calendar(w, { kind: 'shift_renewal', newDate: '2026-11-20', reason: 'lo movieron' });
    expect(pv.body.withdrawnCharges).toHaveLength(1);
    expect(r.status).toBe(201);
    expect(await starts(w)).toEqual(['2026-10-07']);
    at('2026-11-16');
    expect((await charges(w))[1]).toMatchObject({ cycle: { start: '2026-11-20' }, dueDate: '2026-11-20' });
  });

  it('si solo se corre un día, el cargo sigue y vence en la fecha nueva', async () => {
    const w = await world();
    at('2026-11-04');
    const { pv, r } = await calendar(w, { kind: 'shift_renewal', newDate: '2026-11-08', reason: 'lo movieron' });
    expect(pv.body).toMatchObject({ withdrawnCharges: [], futureCycles: [{ hasCharges: true }] });
    expect(r.status).toBe(201);
    expect((await charges(w))[1]).toMatchObject({ dueDate: '2026-11-08' });
  });
});

describe('Cortesías y eliminación con el cargo ya visible', () => {
  it('terminar la cortesía antes de que empiece el mes vuelve a cobrarlo', async () => {
    const w = await world();
    const c = ok(await api.post(w.t, `/seats/${w.seat.id}/courtesies`, { kind: 'permanent', reason: 'amiga', debtHandling: 'keep' }));
    at('2026-11-04');
    expect((await charges(w))[1]).toMatchObject({ mode: 'courtesy', net: '0.00' });
    ok(await api.post(w.t, `/courtesies/${c.id}/end`));
    expect((await charges(w))[1]).toMatchObject({ mode: 'full_cycle', net: '20.00', pending: '20.00' });
  });

  it('una cortesía de un ciclo no se gasta si el servicio se suspende antes de que empiece', async () => {
    const w = await world();
    ok(await api.post(w.t, `/seats/${w.seat.id}/courtesies`, { kind: 'cycles', cycles: 1, reason: 'regalo', debtHandling: 'keep' }));
    at('2026-11-04');
    const list = async () => ok(await api.get(w.t, `/seats/${w.seat.id}/courtesies`)).items[0];
    await charges(w);
    expect(await list()).toMatchObject({ status: 'ended', cyclesUsed: 1 });
    expect((await calendar(w, { kind: 'suspend', reason: 'pausa' })).r.status).toBe(201);
    expect(await list()).toMatchObject({ status: 'active', cyclesUsed: 0, endedAt: null });
  });

  it('al eliminar el servicio, el mes que no empezó no se convierte en préstamo', async () => {
    const w = await world();
    at('2026-11-04');
    await charges(w);
    const pv = ok(await api.post(w.t, `/subscriptions/${w.svc.id}/delete/preview`));
    expect(pv.totalPendingDebt).toBe('20.00'); // solo octubre
    const del = ok(await api.post(w.t, `/subscriptions/${w.svc.id}/delete`, { force: true, unpaidHandling: 'convert_to_loan' }));
    expect(del.convertedLoans).toEqual([expect.objectContaining({ principal: '20.00' })]);
  });
});
