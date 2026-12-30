import { timingSafeEqual } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import * as backups from '../../application/backups.js';
import { purgeExpired } from '../../application/capture.js';
import { deletePendingFiles, purgeDeletedUsers } from '../../application/account.js';
import { purgeExpiredExports } from '../../application/exports.js';
import { todayIn, zoneOr } from '../../domain/localDate.js';
import { timezoneOf } from '../../application/profile.js';
import { inTx, rows } from '../../infra/db/db.js';
import { sql } from 'kysely';
import { AppError } from '../errors.js';
import { parse, withCtx, withIdempotency, type HttpDeps } from '../context.js';
import * as s from '../schemas.js';

const idParam = z.object({ id: s.uuid });

/** Respaldos recuperables y restauración con vista previa y copia de recuperación (09 §6). */
export function backupRoutes(app: FastifyInstance, deps: HttpDeps) {
  const bd = (): backups.BackupDeps => ({ files: deps.capture.files, key: deps.backup.key });

  app.post('/backups', async (req, reply) => {
    const b = parse(s.backupCreate, req.body ?? {});
    reply.code(201);
    return withCtx(deps, req, (ctx) => backups.createBackup(ctx, bd(), 'manual', b.note));
  });
  app.get('/backups', async (req) => ({ items: await withCtx(deps, req, (ctx) => backups.listBackups(ctx)) }));
  app.post('/backups/import', async (req, reply) => {
    const b = parse(s.backupImport, req.body);
    const bytes = Buffer.from(b.contentBase64, 'base64');
    if (bytes.length === 0) throw new AppError(422, 'VALIDATION_ERROR', 'El archivo está vacío o no es base64 válido');
    reply.code(201);
    return withCtx(deps, req, (ctx) => backups.importBackup(ctx, bd(), bytes));
  });
  app.get('/backups/:id', async (req) => {
    const { id } = parse(idParam, req.params);
    return withCtx(deps, req, (ctx) => backups.getBackup(ctx, id));
  });
  app.get('/backups/:id/download', async (req, reply) => {
    const { id } = parse(idParam, req.params);
    const f = await withCtx(deps, req, (ctx) => backups.downloadBackup(ctx, bd(), id));
    return reply.header('content-type', 'application/octet-stream').header('content-disposition', `attachment; filename="${f.filename}"`).header('cache-control', 'private, no-store').send(f.bytes);
  });
  app.post('/backups/:id/delete', async (req) => {
    const { id } = parse(idParam, req.params);
    return withCtx(deps, req, (ctx) => backups.deleteBackup(ctx, bd(), id));
  });
  app.post('/backups/:id/restore/preview', async (req) => {
    const { id } = parse(idParam, req.params);
    const b = parse(s.restoreMode, req.body);
    return withCtx(deps, req, (ctx) => backups.previewRestore(ctx, bd(), id, b.mode));
  });
  app.post('/backups/:id/restore', async (req, reply) => {
    const { id } = parse(idParam, req.params);
    const b = parse(s.restoreConfirm, req.body);
    return withIdempotency(deps, req, reply, `POST /backups/${id}/restore`, b, async (ctx) => ({ status: 200, body: await backups.restoreBackup(ctx, bd(), id, b.mode, b.previewToken) }));
  });
}

/**
 * Trabajo diario (cron-job.org, D-79): crea las copias automáticas que toquen, elimina los originales de captura vencidos y purga las claves
 * de idempotencia de más de 7 días. El fallo de un usuario no impide atender a los demás.
 * No usa token de usuario: se autentica con un secreto compartido y nunca ejecuta cobros ni pagos.
 */
export function jobRoutes(root: FastifyInstance, deps: HttpDeps) {
  // Los servicios de cron (cron-job.org y similares) mandan el POST con un Content-Type que Fastify no entiende (p. ej. form-urlencoded o text/plain)
  // y sin cuerpo útil: se acepta cualquiera y se ignora el cuerpo. Solo en esta ruta; el resto de la API sigue exigiendo JSON.
  void root.register(async (app) => {
  app.addContentTypeParser('*', (_req, _payload, done) => done(null, undefined));
  app.post('/jobs/daily', async (req, reply) => {
    const secret = deps.cronSecret;
    if (!secret) return reply.status(404).send({ error: { code: 'NOT_FOUND', message: 'Route not found', requestId: req.id } });
    const given = Buffer.from(String(req.headers['x-cron-secret'] ?? ''));
    const want = Buffer.from(secret);
    if (given.length !== want.length || !timingSafeEqual(given, want)) throw new AppError(401, 'UNAUTHENTICATED', 'Invalid cron secret');
    const bk = { files: deps.capture.files, key: deps.backup.key };
    const auto = await backups.runDueBackups({ db: deps.db, now: deps.now, timeZone: deps.timeZone, previewSecret: deps.previewSecret, backup: bk });
    const owners = await rows<{ owner_id: string }>(deps.db, sql`select distinct owner_id from source_document where file_key is not null`);
    let purged = 0;
    let purgeFailed = 0;
    for (const o of owners) {
      try {
        purged += await inTx(deps.db, async (trx) => {
          const ctx = { trx, ownerId: o.owner_id, actorId: o.owner_id, today: todayIn(zoneOr(await timezoneOf(trx, o.owner_id), deps.timeZone), deps.now()), nowMs: deps.now().getTime(), previewSecret: deps.previewSecret };
          return (await purgeExpired(ctx, deps.capture, 90)).deleted;
        });
      } catch (err) {
        purgeFailed += 1;
        req.log.error({ err }, 'originals purge failed for one owner');
      }
    }
    // Los reintentos solo tienen sentido en minutos u horas: el resultado guardado se conserva 7 días (0005).
    const weekAgo = new Date(deps.now().getTime() - 7 * 86_400_000).toISOString();
    const idempotencyPurged = (await rows<{ key: string }>(deps.db, sql`delete from idempotency_record where created_at < ${weekAgo}::timestamptz returning key`)).length;
    const exportsExpired = await purgeExpiredExports({ db: deps.db, now: deps.now, files: deps.capture.files });
    const tombstones = await purgeDeletedUsers(deps.db, deps.now());
    const accountFiles = await deletePendingFiles(deps.db, deps.capture.files);
    if (accountFiles.pending > 0) req.log.error(accountFiles, 'some files of deleted accounts could not be removed');
    return reply.send({ backups: auto, originalsPurged: purged, originalsPurgeFailed: purgeFailed, idempotencyPurged, exportsExpired, deletedAccountMarksCleared: tombstones, deletedAccountFiles: accountFiles });
  });
  });
}
