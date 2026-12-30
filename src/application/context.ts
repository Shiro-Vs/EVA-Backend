import type { LocalDate } from '../domain/localDate.js';
import type { Trx } from '../infra/db/db.js';

/** Contexto de un caso de uso: siempre el propietario sale del token, nunca del cuerpo (09 §2). */
export interface Ctx {
  trx: Trx;
  ownerId: string;
  actorId: string;
  today: LocalDate;
  nowMs: number; // reloj inyectable (token de vista previa)
  previewSecret: string;
}

/**
 * Abre una transacción corta con el contexto del usuario. Lo reciben los casos de uso que esperan a la IA: leen, cierran,
 * llaman al modelo SIN ocupar una conexión de la base, y vuelven a abrir para guardar.
 */
export type Run = <T>(fn: (ctx: Ctx) => Promise<T>) => Promise<T>;

export const iso = (d: unknown): string => (d instanceof Date ? d.toISOString() : String(d));
export const ts = (d: unknown): string => (d instanceof Date ? d.toISOString() : String(d));
