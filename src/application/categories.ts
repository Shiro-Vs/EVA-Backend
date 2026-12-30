import { sql } from 'kysely';
import { conflict, notFound, unprocessable } from '../http/errors.js';
import { audit } from '../infra/audit.js';
import { one, rows, type Trx } from '../infra/db/db.js';
import { ts, type Ctx } from './context.js';

/** Categorías sugeridas al crear el perfil (12 §11): editables y archivables, sin importar saldos ni historial. */
export const SUGGESTED_CATEGORIES = ['Servicios', 'Comida', 'Transporte', 'Tecnología', 'Salud', 'Ocio', 'Hogar', 'Otros', 'Minigastos'] as const;

export type CategoryKind = 'expense' | 'income' | 'both';

export async function seedCategories(trx: Trx, ownerId: string) {
  for (let i = 0; i < SUGGESTED_CATEGORIES.length; i++) {
    await sql`insert into category (owner_id, name, sort_order) values (${ownerId}, ${SUGGESTED_CATEGORIES[i]!}, ${i}) on conflict do nothing`.execute(trx);
  }
}

interface Row { id: string; parent_id: string | null; name: string; icon: string | null; color: string | null; kind: CategoryKind; sort_order: number; status: string; version: number; created_at: unknown }

const node = (r: Row) => ({
  id: r.id,
  parentId: r.parent_id,
  name: r.name,
  icon: r.icon,
  color: r.color,
  kind: r.kind,
  sortOrder: r.sort_order,
  status: r.status,
  version: r.version,
  createdAt: ts(r.created_at),
});

/** Árbol de dos niveles (D-29): categoría → subcategorías, respetando el orden personalizado. */
export async function listCategories(ctx: Ctx, status?: string) {
  const all = await rows<Row>(ctx.trx, status
    ? sql<Row>`select id, parent_id, name, icon, color, kind, sort_order, status, version, created_at from category where owner_id = ${ctx.ownerId} and status = ${status} order by sort_order asc, lower(name) asc`
    : sql<Row>`select id, parent_id, name, icon, color, kind, sort_order, status, version, created_at from category where owner_id = ${ctx.ownerId} order by sort_order asc, lower(name) asc`);
  const byParent = new Map<string, Row[]>();
  for (const r of all) if (r.parent_id) byParent.set(r.parent_id, [...(byParent.get(r.parent_id) ?? []), r]);
  const present = new Set(all.map((r) => r.id));
  // Una subcategoría cuyo padre no pasó el filtro (p. ej. padre archivado) se muestra como raíz para no perderla.
  return all.filter((r) => !r.parent_id || !present.has(r.parent_id)).map((r) => ({ ...node(r), children: (byParent.get(r.id) ?? []).map(node) }));
}

async function load(ctx: Ctx, id: string) {
  const c = await one<Row>(ctx.trx, sql<Row>`select id, parent_id, name, icon, color, kind, sort_order, status, version, created_at from category where owner_id = ${ctx.ownerId} and id = ${id} for update`);
  if (!c) throw notFound('Category');
  return c;
}

async function assertNameFree(ctx: Ctx, parentId: string | null, name: string, exceptId?: string) {
  const dup = await one(ctx.trx, sql`
    select 1 from category where owner_id = ${ctx.ownerId} and coalesce(parent_id, '00000000-0000-0000-0000-000000000000'::uuid) = coalesce(${parentId}::uuid, '00000000-0000-0000-0000-000000000000'::uuid)
      and lower(name) = lower(${name}) and (${exceptId ?? null}::uuid is null or id <> ${exceptId ?? null})`);
  if (dup) throw conflict('CATEGORY_NAME_EXISTS', 'Ya existe una categoría con ese nombre en este nivel');
}

export async function createCategory(ctx: Ctx, i: { name: string; parentId?: string | null; icon?: string | null; color?: string | null; kind?: CategoryKind }) {
  const name = i.name.trim();
  let inheritedKind: CategoryKind = i.kind ?? 'both';
  if (i.parentId) {
    const p = await load(ctx, i.parentId);
    if (p.parent_id) throw unprocessable('CATEGORY_DEPTH_EXCEEDED', 'Solo hay dos niveles: categoría y subcategoría');
    if (p.status !== 'active') throw unprocessable('CATEGORY_ARCHIVED', 'La categoría padre está archivada');
    if (!i.kind) inheritedKind = p.kind;
  }
  await assertNameFree(ctx, i.parentId ?? null, name);
  const maxOrder = await one<{ m: number | null }>(ctx.trx, i.parentId
    ? sql<{ m: number | null }>`select max(sort_order) as m from category where owner_id = ${ctx.ownerId} and parent_id = ${i.parentId}`
    : sql<{ m: number | null }>`select max(sort_order) as m from category where owner_id = ${ctx.ownerId} and parent_id is null`);
  const nextOrder = (maxOrder?.m ?? -1) + 1;
  const r = await one<{ id: string }>(ctx.trx, sql<{ id: string }>`
    insert into category (owner_id, parent_id, name, icon, color, kind, sort_order)
    values (${ctx.ownerId}, ${i.parentId ?? null}, ${name}, ${i.icon ?? null}, ${i.color ?? null}, ${inheritedKind}, ${nextOrder})
    returning id`);
  await audit(ctx.trx, { ownerId: ctx.ownerId, actorId: ctx.actorId, action: 'category.create', entityType: 'category', entityId: r!.id, changes: { name, parentId: i.parentId ?? null, kind: inheritedKind } });
  return getCategory(ctx, r!.id);
}

export async function getCategory(ctx: Ctx, id: string) {
  const c = await one<Row>(ctx.trx, sql<Row>`select id, parent_id, name, icon, color, kind, sort_order, status, version, created_at from category where owner_id = ${ctx.ownerId} and id = ${id}`);
  if (!c) throw notFound('Category');
  return node(c);
}

/** Renombrar o cambiar ícono, color o tipo no rompe el historial: todo se enlaza por id (RN-CL01). */
export async function patchCategory(ctx: Ctx, id: string, version: number, p: { name?: string; icon?: string | null; color?: string | null; kind?: CategoryKind }) {
  const c = await load(ctx, id);
  if (c.version !== version) throw conflict('CONFLICT_VERSION', 'The category was modified; reload and retry');
  const name = p.name === undefined ? c.name : p.name.trim();
  if (name.toLowerCase() !== c.name.toLowerCase()) await assertNameFree(ctx, c.parent_id, name, id);
  const nextKind = p.kind ?? c.kind;
  await sql`
    update category set name = ${name}, icon = ${p.icon === undefined ? c.icon : p.icon}, color = ${p.color === undefined ? c.color : p.color}, kind = ${nextKind}
    where owner_id = ${ctx.ownerId} and id = ${id}`.execute(ctx.trx);
  if (!c.parent_id && p.kind !== undefined && p.kind !== c.kind) {
    await sql`update category set kind = ${nextKind} where owner_id = ${ctx.ownerId} and parent_id = ${id}`.execute(ctx.trx);
  }
  await audit(ctx.trx, { ownerId: ctx.ownerId, actorId: ctx.actorId, action: 'category.update', entityType: 'category', entityId: id, changes: { before: c.name, after: name, kind: nextKind } });
  return getCategory(ctx, id);
}

/** Reordena categorías (principales o hermanas dentro de una misma padre) según la posición en `ids`. */
export async function reorderCategories(ctx: Ctx, ids: string[]) {
  for (let idx = 0; idx < ids.length; idx++) {
    await sql`update category set sort_order = ${idx} where owner_id = ${ctx.ownerId} and id = ${ids[idx]!}`.execute(ctx.trx);
  }
  await audit(ctx.trx, { ownerId: ctx.ownerId, actorId: ctx.actorId, action: 'category.reorder', entityType: 'category', entityId: ids[0] ?? ctx.ownerId, changes: { count: ids.length } });
  return listCategories(ctx);
}

/** Archivar conserva el historial; una categoría archivada ya no se ofrece para clasificar. Archivar una raíz archiva sus subcategorías. */
export async function archiveCategory(ctx: Ctx, id: string) {
  const c = await load(ctx, id);
  await sql`update category set status = 'archived' where owner_id = ${ctx.ownerId} and (id = ${id} or parent_id = ${id})`.execute(ctx.trx);
  await audit(ctx.trx, { ownerId: ctx.ownerId, actorId: ctx.actorId, action: 'category.archive', entityType: 'category', entityId: id, changes: { name: c.name } });
  return getCategory(ctx, id);
}

export async function restoreCategory(ctx: Ctx, id: string) {
  const c = await load(ctx, id);
  if (c.parent_id) {
    const p = await load(ctx, c.parent_id);
    if (p.status !== 'active') throw unprocessable('CATEGORY_ARCHIVED', 'Restaura primero la categoría padre');
  }
  await sql`update category set status = 'active' where owner_id = ${ctx.ownerId} and id = ${id}`.execute(ctx.trx);
  await audit(ctx.trx, { ownerId: ctx.ownerId, actorId: ctx.actorId, action: 'category.restore', entityType: 'category', entityId: id });
  return getCategory(ctx, id);
}

/** Dónde se usa una categoría: cuenta por tabla. Lo que tiene historial o configuración no se borra (se archiva). */
const USAGE: Array<[string, string]> = [
  ['financial_operation', 'movimientos'], ['operation_item', 'detalles de movimientos'], ['classification_rule', 'reglas'], ['classification_decision', 'clasificaciones registradas'],
  ['movement_proposal', 'propuestas de captura'], ['sender_rule', 'reglas por remitente'], ['subscription', 'servicios'], ['budget', 'presupuestos'], ['recurring_template', 'recurrentes'], ['receivable', 'cuentas por cobrar'],
];

/** Elimina una categoría SOLO si no tiene subcategorías ni uso. Si no, explica por qué y sugiere archivarla. */
export async function deleteCategory(ctx: Ctx, id: string) {
  const c = await load(ctx, id);
  const kids = await one<{ n: string }>(ctx.trx, sql<{ n: string }>`select count(*) as n from category where owner_id = ${ctx.ownerId} and parent_id = ${id}`);
  if (Number(kids?.n ?? 0) > 0) throw conflict('CATEGORY_HAS_CHILDREN', 'Tiene subcategorías: elimínalas primero o archiva toda la categoría', { children: Number(kids!.n) });
  const usage: Record<string, number> = {};
  for (const [table, label] of USAGE) {
    const r = await one<{ n: string }>(ctx.trx, sql<{ n: string }>`select count(*) as n from ${sql.table(table)} where owner_id = ${ctx.ownerId} and category_id = ${id}`);
    if (Number(r?.n ?? 0) > 0) usage[label] = Number(r!.n);
  }
  if (Object.keys(usage).length > 0) throw conflict('CATEGORY_IN_USE', 'La categoría está en uso: no se puede eliminar sin romper tu historial. Puedes archivarla', { usage });
  await sql`delete from category where owner_id = ${ctx.ownerId} and id = ${id}`.execute(ctx.trx);
  await audit(ctx.trx, { ownerId: ctx.ownerId, actorId: ctx.actorId, action: 'category.delete', entityType: 'category', entityId: id, changes: { name: c.name } });
  return { id, deleted: true };
}

/** La categoría debe existir, ser del usuario y estar activa para clasificar con ella. */
/** Con `direction`, además exige que la categoría sirva para ese lado: una solo de ingresos no clasifica un gasto, ni al revés (D-97). */
export async function assertActiveCategory(ctx: Ctx, id: string, direction?: 'income' | 'expense') {
  const c = await one<{ status: string; name: string; kind: CategoryKind }>(ctx.trx, sql<{ status: string; name: string; kind: CategoryKind }>`select status, name, kind from category where owner_id = ${ctx.ownerId} and id = ${id}`);
  if (!c) throw notFound('Category');
  if (c.status !== 'active') throw unprocessable('CATEGORY_ARCHIVED', 'La categoría está archivada');
  if (direction && !kindFits(c.kind, direction)) {
    throw unprocessable('CATEGORY_KIND_MISMATCH', c.kind === 'income'
      ? `«${c.name}» es una categoría solo de ingresos: elige otra para este gasto`
      : `«${c.name}» es una categoría solo de gastos: elige otra para este ingreso`, { categoryId: id, categoryKind: c.kind, direction });
  }
}

export const kindFits = (kind: CategoryKind, direction: 'income' | 'expense') => kind === 'both' || kind === direction;

/** La categoría guardada si todavía sirve; si no, ninguna. Para registros que ya no se pueden editar y no deben quedar bloqueados. */
export async function usableCategory(ctx: Ctx, id: string | null, direction: 'income' | 'expense', opts: { allowArchived?: boolean } = {}): Promise<string | null> {
  if (!id) return null;
  const c = await one<{ status: string; kind: CategoryKind }>(ctx.trx, sql<{ status: string; kind: CategoryKind }>`select status, kind from category where owner_id = ${ctx.ownerId} and id = ${id}`);
  return c && (c.status === 'active' || opts.allowArchived) && kindFits(c.kind, direction) ? id : null;
}
