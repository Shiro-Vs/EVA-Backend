import { afterAll, describe, expect, it } from 'vitest';
import { makeApi, type Res } from '../helpers/api.js';
import { pool } from '../helpers/db.js';
import { createAccount, createContact, createService } from '../helpers/scenarios.js';

const api = makeApi();
afterAll(async () => { await api.app.close(); await pool.end(); });
const ok = (r: Res) => { expect([200, 201], JSON.stringify(r.body)).toContain(r.status); return r.body; };
const code = (r: Res) => r.body?.error?.code;
const user = async () => { api.setNow(new Date('2026-10-12T17:00:00Z')); return (await api.newUser()).token; };

describe('Nombres únicos (D-97)', () => {
  it('dos contactos activos no se llaman igual, ni con mayúsculas o espacios distintos', async () => {
    const t = await user();
    const juan = await createContact(api, t, 'Juan');
    const dup = await api.post(t, '/contacts', { name: '  JUAN ' });
    expect(dup.status).toBe(409);
    expect(code(dup)).toBe('CONTACT_NAME_EXISTS');
    expect(dup.body.error.details).toEqual({ existingId: juan.id });
    const perez = await createContact(api, t, 'Juan Pérez');
    expect(code(await api.patch(t, `/contacts/${perez.id}`, { name: 'juan' }, perez.version))).toBe('CONTACT_NAME_EXISTS');
    ok(await api.patch(t, `/contacts/${juan.id}`, { name: 'JUAN', phone: '999' }, juan.version)); // el suyo propio sí
    await createContact(api, await user(), 'Juan'); // otro usuario no se entera
  });

  it('un contacto archivado libera su nombre, y al restaurarlo hay que distinguirlo', async () => {
    const t = await user();
    const a = await createContact(api, t, 'Juan');
    ok(await api.post(t, `/contacts/${a.id}/archive`));
    await createContact(api, t, 'Juan');
    expect(code(await api.post(t, `/contacts/${a.id}/restore`))).toBe('CONTACT_NAME_EXISTS');
    const v = ok(await api.get(t, `/contacts/${a.id}`)).version;
    ok(await api.patch(t, `/contacts/${a.id}`, { name: 'Juan del trabajo' }, v));
    ok(await api.post(t, `/contacts/${a.id}/restore`));
  });

  it('las cuentas también', async () => {
    const t = await user();
    const bcp = await createAccount(api, t, 'BCP');
    expect(code(await api.post(t, '/accounts', { name: 'bcp', type: 'wallet' }))).toBe('ACCOUNT_NAME_EXISTS');
    const yape = await createAccount(api, t, 'Yape', '10.00', 'wallet');
    expect(code(await api.patch(t, `/accounts/${yape.id}`, { name: 'BCP' }, yape.version))).toBe('ACCOUNT_NAME_EXISTS');
    ok(await api.post(t, `/accounts/${bcp.id}/archive`));
    await createAccount(api, t, 'BCP', '1.00');
    expect(code(await api.post(t, `/accounts/${bcp.id}/restore`))).toBe('ACCOUNT_NAME_EXISTS');
  });

  it('dos altas simultáneas con el mismo nombre crean una sola', async () => {
    const t = await user();
    await api.get(t, '/me');
    const rs = await Promise.all([1, 2, 3].map(() => api.post(t, '/contacts', { name: 'Juan' })));
    expect(rs.map((r) => r.status).sort()).toEqual([201, 409, 409]);
  });

  it('los repetidos de antes siguen funcionando mientras no se renombren', async () => {
    const t = await user();
    const a = await createContact(api, t, 'Juan'); const b = await createContact(api, t, 'Otro');
    await pool.query(`update contact set name = 'Juan' where id = $1`, [b.id]);
    const v = ok(await api.get(t, `/contacts/${b.id}`)).version;
    ok(await api.patch(t, `/contacts/${b.id}`, { name: 'Juan', phone: '1' }, v));
    expect(a.id).not.toBe(b.id);
  });
});

describe('La categoría sirve para el tipo de movimiento (D-97)', () => {
  async function world() {
    const t = await user();
    const acc = await createAccount(api, t, 'BCP', '500.00');
    const mk = async (name: string, kind: string) => ok(await api.post(t, '/categories', { name, kind })).id as string;
    return { t, acc, sueldo: await mk('Sueldo', 'income'), comida: await mk('Almuerzos', 'expense'), ambos: await mk('Varios', 'both') };
  }

  it('un gasto no usa una categoría de ingreso, ni al revés; «ambos» vale para los dos', async () => {
    const w = await world();
    const op = (kind: string, categoryId: string) => api.post(w.t, '/operations', { kind, accountId: w.acc.id, amount: '5.00', categoryId });
    const bad = await op('expense', w.sueldo);
    expect(bad.status).toBe(422);
    expect(code(bad)).toBe('CATEGORY_KIND_MISMATCH');
    expect(bad.body.error.message).toContain('Sueldo');
    expect(code(await op('income', w.comida))).toBe('CATEGORY_KIND_MISMATCH');
    ok(await op('income', w.sueldo)); ok(await op('expense', w.ambos)); ok(await op('income', w.ambos));
    const e = ok(await op('expense', w.comida));
    expect(code(await api.patch(w.t, `/operations/${e.id}`, { categoryId: w.sueldo }, e.version))).toBe('CATEGORY_KIND_MISMATCH');
  });

  it('tampoco en recurrentes, servicios ni cuentas por cobrar', async () => {
    const w = await world();
    const rec = { name: 'Luz', kind: 'expense', accountId: w.acc.id, amount: '30.00', interval: { unit: 'month', count: 1 }, startDate: '2026-10-12' };
    expect(code(await api.post(w.t, '/recurring/templates', { ...rec, categoryId: w.sueldo }))).toBe('CATEGORY_KIND_MISMATCH');
    const svc = await createService(api, w.t);
    expect(code(await api.patch(w.t, `/subscriptions/${svc.id}`, { categoryId: w.sueldo }, svc.version))).toBe('CATEGORY_KIND_MISMATCH');
    expect(code(await api.post(w.t, '/receivables', { counterpartyName: 'Luis', concept: 'Trabajo', amount: '10.00', categoryId: w.comida }))).toBe('CATEGORY_KIND_MISMATCH');
  });

  it('una regla automática no pone una categoría que no corresponde', async () => {
    const w = await world();
    ok(await api.post(w.t, '/classification-rules', { name: 'r', textContains: 'plin', action: 'assign', categoryId: w.sueldo }));
    const e = ok(await api.post(w.t, '/operations', { kind: 'expense', accountId: w.acc.id, amount: '5.00', description: 'plin a Ana' }));
    expect(e.category).toBeNull();
    const i = ok(await api.post(w.t, '/operations', { kind: 'income', accountId: w.acc.id, amount: '5.00', description: 'plin de Ana' }));
    expect(i.category).toMatchObject({ id: w.sueldo });
  });

  it('un cobro y un pago ya guardados no se bloquean si la categoría cambió de tipo después', async () => {
    const w = await world();
    const r = ok(await api.post(w.t, '/receivables', { counterpartyName: 'Luis', concept: 'Trabajo', amount: '10.00', categoryId: w.ambos }));
    const svc = await createService(api, w.t, { categoryId: w.ambos });
    const set = async (kind: string) => ok(await api.patch(w.t, `/categories/${w.ambos}`, { kind }, ok(await api.get(w.t, '/categories')).items.find((c: any) => c.id === w.ambos).version));
    await set('expense');
    ok(await api.post(w.t, `/receivables/${r.id}/collect`, { accountId: w.acc.id }));
    await set('income');
    ok(await api.post(w.t, `/billing-cycles/${svc.currentCycle.id}/supplier-payment`, { accountId: w.acc.id, amount: '45.00' }));
  });
});

describe('Fecha de una reversión (D-97)', () => {
  it('no puede ser anterior al movimiento; el mismo día o después sí', async () => {
    const t = await user();
    const acc = await createAccount(api, t, 'BCP', '500.00');
    const mk = async () => ok(await api.post(t, '/operations', { kind: 'expense', accountId: acc.id, amount: '5.00', date: '2026-10-10' })).id;
    const bad = await api.post(t, `/operations/${await mk()}/reverse`, { reason: 'error', date: '2026-10-09' });
    expect(bad.status).toBe(422);
    expect(code(bad)).toBe('REVERSAL_BEFORE_ORIGINAL');
    ok(await api.post(t, `/operations/${await mk()}/reverse`, { reason: 'error', date: '2026-10-10' }));
    expect(ok(await api.post(t, `/operations/${await mk()}/reverse`, { reason: 'error' })).occurredOn).toBe('2026-10-12');
  });
});
