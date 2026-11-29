import os from 'node:os';
import { describe, expect, it } from 'vitest';
import { repositoriesBlock } from '../server/library';
import { sanitizeNugetConfig } from '../server/nuget';
import { ownedByOther } from '../server/worker';

describe('repositories in the agent instructions', () => {
  it('lists each configured repository with its host, URL and shared clone', () => {
    const block = repositoriesBlock(
      [
        { name: 'Acme.Billing.Api', url: 'https://github.com/acme/Acme.Billing.Api.git' },
        { name: 'Legacy', url: 'https://dev.azure.com/org/Proj/_git/Legacy' },
      ],
      (r) => (r.name === 'Legacy' ? '/data/repos/Legacy' : undefined),
    );
    expect(block).toContain('- Acme.Billing.Api: GitHub, https://github.com/acme/Acme.Billing.Api.git\n');
    expect(block).toContain('- Legacy: Azure Repos, https://dev.azure.com/org/Proj/_git/Legacy (shared clone: /data/repos/Legacy)');
    expect(block).toContain('do not search Azure DevOps');
  });
});

describe('NuGet.Config import', () => {
  const xml = `<?xml version="1.0" encoding="utf-8"?>
<configuration>
  <packageSources>
    <add key="nuget.org" value="https://api.nuget.org/v3/index.json" protocolVersion="3" />
    <add key="Acme" value="https://pkgs.dev.azure.com/org/_packaging/Acme/nuget/v3/index.json" />
    <add key="Local" value="C:\\Projects\\packages" />
    <add key="Share" value="\\\\server\\nuget" />
  </packageSources>
  <packageSourceCredentials>
    <Acme>
      <add key="Username" value="me" />
      <add key="Password" value="AQAAANCMnd8BFdERjHoAwE" />
    </Acme>
    <Other>
      <add key="Username" value="me" />
      <add key="ClearTextPassword" value="secret" />
    </Other>
  </packageSourceCredentials>
</configuration>`;

  it('drops encrypted passwords and unreachable Windows folders, maps the mounted one', () => {
    const { xml: out, removed } = sanitizeNugetConfig(xml, (p) => (p.startsWith('C:\\Projects') ? '/host/packages' : undefined));
    expect(out).toContain('value="/host/packages"');
    expect(out).not.toContain('\\\\server');
    expect(out).not.toContain('<Acme>');
    expect(out).toContain('<Other>');
    expect(out).toContain('https://pkgs.dev.azure.com/org/_packaging/Acme/nuget/v3/index.json');
    expect(removed).toEqual(['\\\\server\\nuget', 'encrypted credentials of Acme']);
  });
});

describe('run owners', () => {
  it('treats runs of this process, dead processes and other containers as not driven elsewhere', () => {
    expect(ownedByOther(undefined)).toBe(false);
    expect(ownedByOther({ pid: process.pid, port: 1, host: os.hostname() })).toBe(false);
    expect(ownedByOther({ pid: 2 ** 22 + 7, port: 1, host: os.hostname() })).toBe(false);
    expect(ownedByOther({ pid: process.ppid, port: 1, host: 'another-container' })).toBe(false);
  });
});
