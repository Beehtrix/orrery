import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { adoAccessToken } from './trackers/azure-devops/rest.js';
import { config } from './config.js';
import { fromHostPath } from './git.js';
import { type TrackerArea, defaults, settings } from './settings.js';
import { errorMessage } from './util.js';

const WINDOWS_PATH = /^(?:[A-Za-z]:[\\/]|\\\\)/;

/** Removes what Linux NuGet cannot use: DPAPI-encrypted passwords and Windows folders outside the mounted workspace. */
export function sanitizeNugetConfig(xml: string, mapPath: (p: string) => string | undefined): { xml: string; removed: string[] } {
  const removed: string[] = [];
  let out = xml.replace(/<add\b[^>]*?\bvalue\s*=\s*"([^"]*)"[^>]*\/>/g, (tag, value: string) => {
    if (!WINDOWS_PATH.test(value)) {
      return tag;
    }
    const mapped = mapPath(value);
    if (mapped) {
      return tag.replace(`"${value}"`, `"${mapped}"`);
    }
    removed.push(value);
    return '';
  });
  out = out.replace(/<packageSourceCredentials>([\s\S]*?)<\/packageSourceCredentials>/g, (_section, inner: string) => {
    const kept = inner.replace(/<([\w.:-]+)>([\s\S]*?)<\/\1>/g, (entry, name: string, body: string) => {
      if (/\bkey\s*=\s*"Password"/.test(body)) {
        removed.push(`encrypted credentials of ${name}`);
        return '';
      }
      return entry;
    });
    return `<packageSourceCredentials>${kept}</packageSourceCredentials>`;
  });
  return { xml: out, removed };
}

/** Copies the mounted Windows NuGet.Config to the Linux user config (`~/.nuget/NuGet/NuGet.Config`). */
export function importNugetConfig(): void {
  const source = path.join(config.importDir, 'NuGet.Config');
  if (!config.inContainer || !existsSync(source)) {
    return;
  }
  try {
    const { xml, removed } = sanitizeNugetConfig(readFileSync(source, 'utf8'), fromHostPath);
    const target = path.join(os.homedir(), '.nuget', 'NuGet', 'NuGet.Config');
    mkdirSync(path.dirname(target), { recursive: true });
    writeFileSync(target, xml);
    console.log(`[nuget] imported ${source}${removed.length ? `, skipped: ${removed.join(', ')}` : ''}`);
  } catch (e) {
    console.warn(`[nuget] could not import ${source}: ${errorMessage(e)}`);
  }
}

/** Credentials for Azure Artifacts feeds, read by the credential provider installed in the image. */
export async function nugetEnv(): Promise<Record<string, string>> {
  if (!config.inContainer || process.env.ARTIFACTS_CREDENTIALPROVIDER_EXTERNAL_FEED_ENDPOINTS || process.env.VSS_NUGET_EXTERNAL_FEED_ENDPOINTS) {
    return {};
  }
  try {
    const orgs = settings.get<TrackerArea[]>('tracker.areas', defaults.areas).map((a) => a.organization);
    const prefixes = ['https://pkgs.dev.azure.com/', ...new Set(orgs.map((o) => `https://${o}.pkgs.visualstudio.com/`))];
    return { ARTIFACTS_CREDENTIALPROVIDER_ACCESSTOKEN: await adoAccessToken(), ARTIFACTS_CREDENTIALPROVIDER_URI_PREFIXES: prefixes.join(';') };
  } catch (e) {
    console.warn(`[nuget] no Azure Artifacts token for the agents: ${errorMessage(e)}`);
    return {};
  }
}
