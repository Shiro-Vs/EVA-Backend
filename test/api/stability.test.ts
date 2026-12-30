import { afterAll, describe, expect, it } from 'vitest';
import { createMemoryStore } from '../../src/infra/capture/files.js';
import type { Analyst, Extractor, FileStore } from '../../src/infra/capture/ports.js';
import { createPool } from '../../src/infra/db/pool.js';
import { buildApp } from '../../src/http/app.js';
import { signDevToken } from '../../src/infra/auth/auth.js';
import { makeApi, type Api } from '../helpers/api.js';
import { DEV_SECRET, pool, testEnv } from '../helpers/db.js';
import { createAccount } from '../helpers/scenarios.js';

afterAll(async () => { await pool.end(); });

const usage = { tokensIn: 10, tokensOut: 5, costEstimate: 0.001 };
const movement = { direction: 'expense', amount: '25.50', currency: 'PEN', occurredOn: '2026-10-10', counterparty: 'Chifa', channel: 'Yape', operationId: null, concept: null, suggestedCategory: null, items: [] };
const extraction = { documentType: 'payment_receipt', isTransaction: true, confidence: 0.9, missingFields: [], warnings: [], movements: [movement] };

/** Una IA que no responde hasta que se le dice, para mirar qué pasa mientras tanto. */
function gate() {
  let open!: () => void;
  const opened = new Promise<void>((r) => { open = r; });
  let waiting = 0;
  const pass = async () => { waiting++; await opened; };
  const until = async (n: number) => { for (let i = 0; i < 400 && waiting < n; i++) await new Promise((r) => setTimeout(r, 10)); expect(waiting).toBe(n); };
  return { open, pass, until };
}
const slowExtractor = (pass: () => Promise<void>): Extractor => ({ provider: 'test', model: 'm', async extract() { await pass(); return { raw: extraction, provider: 'test', model: 'm', usage }; } });
const slowAnalyst = (pass: () => Promise<void>): Analyst => ({ provider: 'test', model: 'm', async answer() { await pass(); return { text: 'Respuesta', provider: 'test', model: 'm', usage }; } });
const busy = () => pool.totalCount - pool.idleCount;
const paste = (a: Api, token: string, text: string) => a.post(token, '/capture/documents', { origin: 'text', text });

describe('La base corta una conexión', () => {
  it('libre o en uso: el proceso sigue vivo y la petición siguiente funciona', async () => {
    const errors: Error[] = [];
    const own = createPool(process.env.TEST_DATABASE_URL!, (e) => errors.push(e), { max: 1 });
    const app = buildApp({ pool: own, env: testEnv(), logLevel: 'silent', files: createMemoryStore() });
    const token = await signDevToken(DEV_SECRET, { userId: crypto.randomUUID(), name: 'Ana', email: 'ana@test.local' });
    const me = () => app.inject({ method: 'GET', url: '/v1/me', headers: { authorization: `Bearer ${token}` } });
    const kill = (pid: number) => pool.query('select pg_terminate_backend($1)', [pid]);
    const pidOf = async () => (await own.query<{ pid: number }>('select pg_backend_pid() as pid')).rows[0]!.pid;
    try {
      expect((await me()).statusCode).toBe(200);

      await kill(await pidOf()); // libre
      for (let i = 0; i < 200 && errors.length === 0; i++) await new Promise((r) => setTimeout(r, 10));
      expect(errors.length).toBeGreaterThan(0);
      expect((await me()).statusCode).toBe(200);

      const c = await own.connect(); // en uso, a mitad de una transacción
      await c.query('begin');
      const pid = (await c.query<{ pid: number }>('select pg_backend_pid() as pid')).rows[0]!.pid;
      const pending = c.query('select pg_sleep(30)').catch((e: Error) => e);
      await kill(pid);
      expect(await pending).toBeInstanceOf(Error);
      c.release(true);
      expect((await me()).statusCode).toBe(200);
    } finally {
      await app.close();
      await own.end();
    }
  });

  it('sin conexiones libres responde 503 y dice que se vuelva a intentar', async () => {
    const own = createPool(process.env.TEST_DATABASE_URL!, () => undefined, { max: 1, connectionTimeoutMillis: 100 });
    const app = buildApp({ pool: own, env: testEnv(), logLevel: 'silent', files: createMemoryStore() });
    const token = await signDevToken(DEV_SECRET, { userId: crypto.randomUUID(), name: 'Ana', email: 'ana@test.local' });
    const c = await own.connect();
    try {
      const r = await app.inject({ method: 'GET', url: '/v1/me', headers: { authorization: `Bearer ${token}` } });
      expect(r.statusCode).toBe(503);
      expect(r.json().error.code).toBe('SERVICE_UNAVAILABLE');
    } finally {
      c.release();
      await app.close();
      await own.end();
    }
  });
});

describe('Mientras la IA responde no se ocupa ninguna conexión', () => {
  it('con más lecturas a la vez que conexiones, el resto de la app sigue funcionando', async () => {
    const g = gate();
    const a = makeApi({ extractor: slowExtractor(g.pass) });
    const u = await a.newUser();
    const n = 8; // el grupo de pruebas tiene 4 conexiones
    const uploads = Array.from({ length: n }, (_, i) => paste(a, u.token, `Comprobante ${i}`));
    await g.until(n);
    expect(busy()).toBe(0);
    expect((await a.get(u.token, '/me')).status).toBe(200);
    expect((await a.get(u.token, '/capture/documents')).body.items.map((d: any) => d.status)).toEqual(Array(n).fill('received'));
    g.open();
    for (const r of await Promise.all(uploads)) {
      expect(r.status, JSON.stringify(r.body)).toBe(201);
      expect(r.body).toMatchObject({ status: 'proposed', duplicate: false });
      expect(r.body.proposals).toHaveLength(1);
    }
    await a.app.close();
  });

  it('tampoco en el análisis, el chat, el consejo del día ni la sugerencia de categoría', async () => {
    const setup = makeApi();
    const u = await setup.newUser();
    const acc = await createAccount(setup, u.token, 'BCP', '1000.00', 'bank', '2026-08-01');
    for (let i = 1; i <= 6; i++) await setup.post(u.token, '/operations', { kind: 'expense', accountId: acc.id, amount: '10.00', date: `2026-10-0${i}` });
    const scope = { from: '2026-10-01', to: '2026-10-12' };
    const chat = (await setup.post(u.token, '/analysis/chats', { scope, saveHistory: true })).body;
    await setup.app.close();

    const g = gate();
    const a = makeApi({ analyst: slowAnalyst(g.pass) });
    const all = [
      a.post(u.token, '/analysis', { scope, question: '¿Cómo voy?', save: true }),
      a.post(u.token, `/analysis/chats/${chat.id}/messages`, { text: 'Hola' }),
      a.get(u.token, '/tips/today'),
      a.get(u.token, '/tips/today'), // la app abierta dos veces: espera el mismo consejo, no pide otro
      a.post(u.token, '/categories/suggest', { text: 'zzqx raro', direction: 'expense' }),
    ];
    await g.until(4);
    expect(busy()).toBe(0);
    expect((await a.get(u.token, '/me')).status).toBe(200);
    g.open();
    const [analysis, message, tip, sameTip, suggestion] = await Promise.all(all);
    expect(analysis!.body).toMatchObject({ saved: true, answer: 'Respuesta' });
    expect(message!.body).toMatchObject({ savedHistory: true, answer: 'Respuesta' });
    expect((await a.get(u.token, `/analysis/chats/${chat.id}`)).body.messages.map((m: any) => m.content)).toEqual(['Hola', 'Respuesta']);
    expect(tip!.body.tip.text).toBe('Respuesta');
    expect(sameTip!.body).toEqual(tip!.body);
    expect(suggestion!.status).toBe(200);
    expect((await a.get(u.token, '/capture/usage')).body.today.used).toBe(3); // análisis, chat y un solo consejo
    await a.app.close();
  });

  it('si el chat se borra mientras la IA responde, avisa y el uso queda contado', async () => {
    const g = gate();
    const a = makeApi({ analyst: slowAnalyst(g.pass) });
    const u = await a.newUser();
    const chat = (await a.post(u.token, '/analysis/chats', { scope: { from: '2026-10-01', to: '2026-10-12' }, saveHistory: true })).body;
    const sending = a.post(u.token, `/analysis/chats/${chat.id}/messages`, { text: 'Hola' });
    await g.until(1);
    expect((await a.post(u.token, `/analysis/chats/${chat.id}/delete`)).status).toBe(200);
    g.open();
    expect((await sending).status).toBe(404);
    expect((await a.get(u.token, '/capture/usage')).body.today.used).toBe(1);
    await a.app.close();
  });
});

describe('Lecturas interrumpidas o repetidas', () => {
  it('el mismo archivo enviado dos veces a la vez crea un solo documento y no deja archivos sueltos', async () => {
    const stored = new Set<string>();
    const mem = createMemoryStore();
    const files: FileStore = { ...mem, async put(k, b) { stored.add(k); await mem.put(k, b); }, async delete(k) { stored.delete(k); await mem.delete(k); } };
    const a = makeApi({ extractor: slowExtractor(async () => undefined), files });
    const u = await a.newUser();
    const send = () => a.post(u.token, '/capture/documents', { origin: 'photo', mime: 'image/png', contentBase64: Buffer.from('misma foto').toString('base64') });
    const res = await Promise.all([send(), send(), send()]);
    expect(res.map((r) => r.status).sort()).toEqual([200, 200, 201]);
    expect(new Set(res.map((r) => r.body.id)).size).toBe(1);
    const docs = (await a.get(u.token, '/capture/documents')).body.items;
    expect(docs).toHaveLength(1);
    expect(docs[0].attempts).toBe(1);
    expect([...stored]).toEqual([`${u.id}/${docs[0].id}`]);
    await a.app.close();
  });

  it('si el servidor se reinició a mitad, el documento pasa a fallido y se puede reintentar; el resultado tardío no pisa al nuevo', async () => {
    const g = gate();
    let first = true;
    const extractor: Extractor = { provider: 'test', model: 'm', async extract() {
      const late = first; first = false;
      if (late) await g.pass();
      return { raw: { ...extraction, movements: [{ ...movement, amount: late ? '1.00' : '2.00' }] }, provider: 'test', model: 'm', usage };
    } };
    const a = makeApi({ extractor });
    const u = await a.newUser();
    const lost = paste(a, u.token, 'Comprobante lento');
    await g.until(1);
    const id = (await a.get(u.token, '/capture/documents')).body.items[0].id as string;
    expect((await a.post(u.token, `/capture/documents/${id}/retry`)).body.error.code).toBe('DOCUMENT_NOT_FAILED'); // todavía se está leyendo

    await pool.query('alter table source_document disable trigger source_document_touch');
    await pool.query(`update source_document set updated_at = now() - interval '6 minutes' where id = $1`, [id]);
    await pool.query('alter table source_document enable trigger source_document_touch');
    expect((await a.get(u.token, `/capture/documents/${id}`)).body).toMatchObject({ status: 'failed', error: { code: 'INTERRUPTED' } });

    const again = await a.post(u.token, `/capture/documents/${id}/retry`);
    expect(again.body).toMatchObject({ status: 'proposed', attempts: 2, error: null });
    g.open();
    await lost;
    const end = (await a.get(u.token, `/capture/documents/${id}`)).body;
    expect(end.proposals.map((p: any) => p.amount)).toEqual(['2.00']);
    await a.app.close();
  });

  it('si el almacenamiento falla al reintentar, el documento no se queda «en curso»', async () => {
    const mem = createMemoryStore();
    let ok = false;
    const files: FileStore = { ...mem, async get(k) { if (!ok) throw new Error('almacenamiento caído'); return mem.get(k); } };
    let calls = 0;
    const extractor: Extractor = { provider: 'test', model: 'm', async extract() { if (calls++ === 0) throw new Error('fallo'); return { raw: extraction, provider: 'test', model: 'm', usage }; } };
    const a = makeApi({ extractor, files });
    const u = await a.newUser();
    const doc = (await a.post(u.token, '/capture/documents', { origin: 'photo', mime: 'image/png', contentBase64: Buffer.from('foto').toString('base64') })).body;
    expect(doc.status).toBe('failed');
    expect((await a.post(u.token, `/capture/documents/${doc.id}/retry`)).status).toBe(500);
    expect((await a.get(u.token, `/capture/documents/${doc.id}`)).body.status).toBe('failed');
    ok = true;
    expect((await a.post(u.token, `/capture/documents/${doc.id}/retry`)).body.status).toBe('proposed');
    await a.app.close();
  });
});

describe('Límite de peticiones por persona', () => {
  it('corta a quien se pasa, no a los demás, y se libera al minuto siguiente', async () => {
    const a = makeApi({ env: { RATE_LIMIT_PER_MINUTE: '5' } });
    const [u, other] = [await a.newUser(), await a.newUser()];
    for (let i = 0; i < 5; i++) expect((await a.get(u.token, '/me')).status).toBe(200);
    const cut = await a.get(u.token, '/me');
    expect(cut.status).toBe(429);
    expect(cut.body.error.code).toBe('RATE_LIMITED');
    expect(Number(cut.headers['retry-after'])).toBeGreaterThan(0);
    expect((await a.get(other.token, '/me')).status).toBe(200);
    expect((await a.call({ method: 'GET', url: '/healthz' })).status).toBe(200);
    a.setNow(new Date('2026-10-12T17:01:01Z'));
    expect((await a.get(u.token, '/me')).status).toBe(200);
    await a.app.close();
  });

  it('las rutas de IA tienen un límite propio más bajo', async () => {
    const a = makeApi({ env: { RATE_LIMIT_AI_PER_MINUTE: '2' }, extractor: slowExtractor(async () => undefined) });
    const u = await a.newUser();
    expect((await paste(a, u.token, 'uno')).status).toBe(201);
    expect((await a.post(u.token, '/categories/suggest', { text: 'taxi' })).status).toBe(200);
    expect((await paste(a, u.token, 'tres')).status).toBe(429);
    expect((await a.get(u.token, '/me')).status).toBe(200);
    await a.app.close();
  });
});

describe('Eliminar la cuenta y sus archivos', () => {
  const PHRASE = 'ELIMINAR MI CUENTA';
  function world() {
    const mem = createMemoryStore();
    const state = { down: false };
    const files: FileStore = { ...mem, async delete(k) { if (state.down) throw new Error('almacenamiento caído'); await mem.delete(k); } };
    const a = makeApi({ files, extractor: slowExtractor(async () => undefined), env: { CRON_SECRET: 'cron-secret-de-prueba' } });
    return { a, mem, state };
  }
  async function person(a: Api) {
    const u = await a.newUser();
    const doc = (await a.post(u.token, '/capture/documents', { origin: 'photo', mime: 'image/png', contentBase64: Buffer.from('mi foto').toString('base64') })).body;
    return { u, key: `${u.id}/${doc.id}` };
  }
  const remove = async (a: Api, token: string) => {
    const p = (await a.get(token, '/me/deletion/preview')).body;
    return a.call({ method: 'POST', url: '/v1/me/deletion', token, body: { previewToken: p.previewToken, confirm: PHRASE } });
  };
  const pending = async (key: string) => (await pool.query('select 1 from pending_file_deletion where file_key = $1', [key])).rowCount;

  it('si la base falla a mitad, no se pierde ni un dato ni un archivo', async () => {
    const { a, mem } = world();
    const { u, key } = await person(a);
    await pool.query(`create function test_block_delete() returns trigger language plpgsql as $$ begin raise exception 'fallo simulado'; end $$`);
    await pool.query('create trigger test_block_delete before delete on user_profile for each row execute function test_block_delete()');
    try {
      expect((await remove(a, u.token)).status).toBe(500);
    } finally {
      await pool.query('drop trigger test_block_delete on user_profile');
      await pool.query('drop function test_block_delete()');
    }
    expect((await a.get(u.token, '/capture/documents')).body.items).toHaveLength(1);
    expect((await mem.get(key)).toString()).toBe('mi foto');
    expect(await pending(key)).toBe(0);
    await a.app.close();
  });

  it('si el almacenamiento falla, la cuenta se elimina igual y el trabajo diario borra lo que faltó', async () => {
    const { a, mem, state } = world();
    const { u, key } = await person(a);
    state.down = true;
    expect((await remove(a, u.token)).body).toMatchObject({ deleted: true, files: 1 });
    expect((await a.get(u.token, '/me')).status).toBe(401);
    expect(await pending(key)).toBe(1);
    state.down = false;
    const job = await a.call({ method: 'POST', url: '/jobs/daily', headers: { 'x-cron-secret': 'cron-secret-de-prueba' } });
    expect(job.status, JSON.stringify(job.body)).toBe(200);
    expect(job.body.deletedAccountFiles).toMatchObject({ pending: 0 });
    expect(await pending(key)).toBe(0);
    await expect(mem.get(key)).rejects.toThrow();
    await a.app.close();
  });
});
