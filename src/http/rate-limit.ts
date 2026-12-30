import type { FastifyInstance } from 'fastify';
import { AppError } from './errors.js';

declare module 'fastify' {
  interface FastifyContextConfig {
    /** La ruta llama a un modelo de IA: además del límite general tiene uno propio, más bajo. */
    ai?: boolean;
  }
}

const WINDOW_MS = 60_000;

/** Contador por persona en ventanas de un minuto, en memoria: el servidor es una sola instancia. */
function counter(max: number) {
  let windowStart = 0;
  let hits = new Map<string, number>();
  /** Segundos que faltan para poder volver a pedir; 0 si la petición cabe. */
  return (who: string, now: number): number => {
    if (now - windowStart >= WINDOW_MS || now < windowStart) { windowStart = now; hits = new Map(); }
    const n = (hits.get(who) ?? 0) + 1;
    hits.set(who, n);
    return n > max ? Math.max(1, Math.ceil((windowStart + WINDOW_MS - now) / 1000)) : 0;
  };
}

/**
 * Límite de peticiones por persona. Va después de comprobar el token, así que quien no lo tiene ya recibió un 401 sin tocar
 * la base. No se limita por IP: detrás del proxy y de las redes móviles muchas personas comparten una.
 */
export function rateLimit(app: FastifyInstance, o: { perMinute: number; aiPerMinute: number; now: () => Date }) {
  const general = counter(o.perMinute);
  const ai = counter(o.aiPerMinute);
  app.addHook('onRequest', async (req, reply) => {
    const who = req.user!.userId;
    const now = o.now().getTime();
    const wait = general(who, now) || (req.routeOptions.config.ai ? ai(who, now) : 0);
    if (wait === 0) return;
    reply.header('Retry-After', String(wait));
    throw new AppError(429, 'RATE_LIMITED', 'Hiciste demasiadas peticiones seguidas. Espera un momento y vuelve a intentarlo.');
  });
}
