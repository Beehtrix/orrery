import type { FastifyRequest } from 'fastify';
import { errorMessage } from './util.js';

/** An error the routes answer with its status; the error handler of the API turns it into `{ error }`. */
export class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }

  get statusCode(): number {
    return this.status;
  }
}

/** An error the routes answer with 400. */
export function badRequest(message: string): HttpError {
  return new HttpError(400, message);
}

/** Runs the work; whatever it throws (other than an HttpError) is answered with `status`, e.g. 502 for a remote service. */
export async function guard<T>(status: number, work: () => Promise<T> | T): Promise<T> {
  try {
    return await work();
  } catch (e) {
    throw e instanceof HttpError ? e : new HttpError(status, errorMessage(e));
  }
}

export const body = <T>(req: FastifyRequest): T => (req.body ?? {}) as T;
export const param = (req: FastifyRequest, name: string): string => (req.params as Record<string, string>)[name];
export const query = (req: FastifyRequest): Record<string, string | undefined> => req.query as Record<string, string | undefined>;
