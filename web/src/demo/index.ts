import { ApiError } from '../api';
import './runs';
import './fixtures/platform';
import './fixtures/mcp';
import './fixtures/chat';
import './fixtures/monitoring';
import './fixtures/dependabot';
import './fixtures/workitems';
import './fixtures/flows';
import './fixtures/deployments';
import './fixtures/automations';
import './fixtures/rabbitmq';
import './fixtures/config';
import './fixtures/e2e';
import './fixtures/compare';
import { dispatch, DemoHttpError } from './router';
import { clone, sleep } from './util';

/** Serves an API call from the simulator with a little latency, so loading states show as they do for real. */
export async function demoApi<T>(method: string, url: string, body?: unknown): Promise<T> {
  await sleep(method === 'GET' ? 120 + Math.random() * 180 : 250 + Math.random() * 250);
  try {
    // Callers may mutate what they get; the simulator's state must not change behind its back.
    return clone((await dispatch(method, url, body)) as T);
  } catch (e) {
    if (e instanceof DemoHttpError) {
      throw new ApiError(e.status, e.message);
    }
    throw new ApiError(500, (e as Error).message);
  }
}
