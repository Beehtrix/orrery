import { describe, expect, it } from 'vitest';
import { passwordSecretName, totp } from '../server/portals';
import { testerPrompt, TEST_ENVIRONMENTS } from '../server/runs/prompts';

describe('vendor portals', () => {
  it('computes RFC 6238 codes', () => {
    // RFC 6238 SHA-1 test seed "12345678901234567890" in base32.
    const seed = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ';
    expect(totp(seed, 59_000)).toBe('287082');
    expect(totp(seed, 1_111_111_109_000)).toBe('081804');
  });

  it('names the password secret after the portal id', () => {
    expect(passwordSecretName('partner-center-uk')).toBe('PORTAL_PARTNER_CENTER_UK_PASSWORD');
  });

  it('tells the tester how to sign in without the password', () => {
    const wi = { id: 1, type: 'Task', title: 'Technical test', state: 'New' } as Parameters<typeof testerPrompt>[0]['workItem'];
    const prompt = testerPrompt(
      {
        workItem: wi,
        branch: 'b',
        baseBranch: 'main',
        adoProject: 'Acme',
        stateAfterPullRequest: 'Resolved',
        test: {
          environment: 'dev',
          siblings: [],
          artifactLinks: [],
          repos: [],
          date: '2026-11-19',
          portals: [
            {
              id: 'pc-uk',
              name: 'Partner Center UK',
              vendor: 'Microsoft',
              instance: 'UK',
              url: 'https://partner.microsoft.com',
              username: 'u@x.com',
              notes: '',
              passwordSecret: 'PORTAL_PC_UK_PASSWORD',
              mfa: true,
            },
          ],
        },
      },
      TEST_ENVIRONMENTS,
    );
    expect(prompt).toContain('instance UK');
    expect(prompt).toContain('`PORTAL_PC_UK_PASSWORD`');
    expect(prompt).toContain('portal_mfa_code');
  });
});
