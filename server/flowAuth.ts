import { execText } from './util.js';

const FLOW_RESOURCE = 'https://service.flow.microsoft.com/';
let flowToken: { value: string; until: number } | undefined;

/** Workflow URLs without a `sig` ("Any user in my tenant") need an Entra token for the flow service; your Microsoft sign-in provides it. */
export async function flowAuthHeader(url: string): Promise<string | undefined> {
  if (/[?&]sig=/.test(url)) {
    return undefined;
  }
  if (!flowToken || flowToken.until < Date.now()) {
    const r = await execText('az', ['account', 'get-access-token', '--resource', FLOW_RESOURCE, '--query', '[accessToken,expiresOn]', '-o', 'tsv'], {
      timeoutMs: 30_000,
    });
    const [token, expires] = r.stdout.trim().split(/\r?\n/);
    if (r.code !== 0 || !token) {
      throw new Error(`The Teams workflow needs your Microsoft sign-in (Settings > Accounts). ${r.stderr.trim().slice(0, 200)}`);
    }
    flowToken = { value: token, until: (Date.parse(expires ?? '') || Date.now() + 30 * 60_000) - 5 * 60_000 };
  }
  return `Bearer ${flowToken.value}`;
}
