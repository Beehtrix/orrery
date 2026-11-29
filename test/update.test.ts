import { describe, expect, it } from 'vitest';

process.env.HOST_WORKSPACE = '/host';
process.env.HOST_WORKSPACE_PATH = 'C:\\src';

const { compareResult, composeEnv, helperRunArgs, parseInspect, toContainerPath, HELPER_NAME } = await import('../server/update/service');

/** `docker inspect` of the compose-started app on Docker Desktop for Windows. */
const inspect = {
  Config: {
    Labels: {
      'com.docker.compose.project': 'orrery',
      'com.docker.compose.service': 'orrery',
      'com.docker.compose.project.working_dir': 'C:\\src\\Orrery',
      'com.docker.compose.project.config_files': 'C:\\src\\Orrery\\docker-compose.yml',
    },
    Env: ['HOST_WORKSPACE_PATH=C:\\src', 'TZ=UTC', 'ARTIFACTS_CREDENTIALPROVIDER_EXTERNAL_FEED_ENDPOINTS=', 'PATH=/usr/bin', 'X=a=b'],
  },
  Mounts: [
    { Source: '/var/lib/docker/volumes/orrery-data/_data', Destination: '/data' },
    { Source: '/run/desktop/mnt/host/c/src', Destination: '/host' },
    { Source: '/run/desktop/mnt/host/c/Users/me/AppData/Roaming/NuGet/NuGet.Config', Destination: '/import/NuGet.Config' },
    { Source: '/run/desktop/mnt/host/c/Users/me/.copilot/mcp-config.json', Destination: '/import/mcp-config.json' },
    { Source: '/run/host-services/docker.proxy.sock', Destination: '/var/run/docker.sock' },
  ],
  HostConfig: { PortBindings: { '8080/tcp': [{ HostPort: '8081' }] }, GroupAdd: ['0'] },
};

describe('self update', () => {
  it('reads the compose project, mounts and settings of the running container', () => {
    const self = parseInspect(inspect, 8080);
    expect(self.project).toBe('orrery');
    expect(self.service).toBe('orrery');
    expect(self.configFiles).toEqual(['C:\\src\\Orrery\\docker-compose.yml']);
    expect(self.env.X).toBe('a=b');
    expect(self.hostPort).toBe('8081');
  });

  it('maps compose label paths written from Windows or by a previous in-app update', () => {
    expect(toContainerPath('C:\\src\\Orrery')).toBe('/host/Orrery');
    expect(toContainerPath('/host/Orrery/docker-compose.yml')).toBe('/host/Orrery/docker-compose.yml');
    expect(toContainerPath('D:\\Elsewhere')).toBeUndefined();
  });

  it('gives compose VM paths for the binds but keeps the Windows workspace path for the app', () => {
    // Given the running container
    const self = parseInspect(inspect, 8080);

    // When building the helper environment
    const env = composeEnv(self, 'abc');

    // Then binds use Docker Desktop VM paths while HOST_WORKSPACE_PATH stays the Windows path the app links to
    expect(env).toEqual({
      GIT_SHA: 'abc',
      COMPOSE_PROJECT_NAME: 'orrery',
      HOST_WORKSPACE_PATH: 'C:\\src',
      HOST_WORKSPACE_MOUNT: '/run/desktop/mnt/host/c/src',
      TZ: 'UTC',
      ARTIFACTS_CREDENTIALPROVIDER_EXTERNAL_FEED_ENDPOINTS: '',
      USERPROFILE: '/run/desktop/mnt/host/c/Users/me',
      NUGET_CONFIG_PATH: '/run/desktop/mnt/host/c/Users/me/AppData/Roaming/NuGet/NuGet.Config',
      HOST_PORT: '8081',
      DOCKER_SOCKET_GID: '0',
    });
  });

  it('runs compose for the app service from a detached helper with the same workspace and Docker socket', () => {
    const args = helperRunArgs(parseInspect(inspect, 8080), '/host/Orrery', ['/host/Orrery/docker-compose.yml'], 'abc', 'docker:cli');
    expect(args.slice(0, 4)).toEqual(['run', '-d', '--name', HELPER_NAME]);
    expect(args).toContain('/run/desktop/mnt/host/c/src:/host');
    expect(args).toContain('/run/host-services/docker.proxy.sock:/var/run/docker.sock');
    expect(args.slice(args.indexOf('docker:cli'))).toEqual([
      'docker:cli',
      'docker',
      'compose',
      '-f',
      '/host/Orrery/docker-compose.yml',
      'up',
      '-d',
      '--build',
      'orrery',
    ]);
  });

  it('refuses to start the helper without the host folder mount', () => {
    const self = parseInspect({ ...inspect, Mounts: [] }, 8080);
    expect(() => helperRunArgs(self, '/host/Orrery', [], 'abc')).toThrow(/not mounted/);
  });

  it('lists the missing commits newest first with their first line', () => {
    const commit = (sha: string, message: string) => ({
      sha,
      html_url: `u/${sha}`,
      commit: { message, author: { name: 'Ann', date: '2026-01-01T00:00:00Z' } },
    });
    const result = compareResult({ status: 'ahead', ahead_by: 2, html_url: 'cmp', commits: [commit('a1', 'First'), commit('b2', 'Second\n\nbody')] });
    expect(result.behind).toBe(2);
    expect(result.latest).toBe('b2');
    expect(result.commits.map((c) => c.message)).toEqual(['Second', 'First']);
  });
});
