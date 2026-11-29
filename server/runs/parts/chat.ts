import { defaultEngineId } from '../../engine/registry.js';
import type { PromptImage } from '../../engine/types.js';
import { bus } from '../../events.js';
import { upstream } from '../../mcp/upstream.js';
import { testPortalsFor } from '../../portals.js';
import { errorMessage } from '../../util.js';
import {
  type TestEnvironment,
  chatInstructions,
  environmentRule,
  portalSection,
} from '../prompts.js';
import { copyRunImages, saveRunImage } from '../live.js';
import { ACTIVE, Run, type RunMeta } from '../run.js';
import { RunManager } from "../manager.js";
import { ImageInput } from "../manager.js";

// ---------- Investigate chat ----------
export function createChat(self: RunManager, input: { message: string; images?: ImageInput[]; servers?: string[]; environment?: string; model?: string; effort?: string }): Run {
    const engine = defaultEngineId();
    const servers = input.servers?.length ? input.servers : self.defaultServers(input.environment);
    const title = (input.message || 'Image').replace(/\s+/g, ' ').slice(0, 80);
    const run = self.create('chat', title, { engine, servers, environment: input.environment, model: input.model, effort: input.effort, aliases: self.aliases() });
    void self.chatSend(run, input.message, input.images);
    return run;
  }

export async function chatSend(self: RunManager, run: Run, text: string, rawImages: ImageInput[] = []): Promise<void> {
    const images = rawImages.map((i): PromptImage => ({ ...i, path: saveRunImage(run.id, i).path }));
    if (run.kind !== 'chat') {
      run.sendUserMessage(text, images);
      return;
    }
    if (run.busy) {
      run.sendUserMessage(text, images);
      return;
    }
    run.pushUser(text, images);
    run.setStatus('running');
    await self.execute(run, async () => {
      const servers = run.meta.servers
        .map((n) => upstream.config(n))
        .filter((c) => c?.enabled)
        .map((c) => ({ name: run.meta.aliases?.[c!.name] ?? c!.name, envTag: c!.envTag, readOnly: c!.readOnly, title: c!.title, catalogId: c!.catalogId }));
      const instructions = chatInstructions(servers, run.meta.environment);
      let prompt = text;
      if (run.chatSession && run.pendingSettings) {
        const live =
          run.pendingSettings === 'model' &&
          (await run.chatSession.configure?.({ model: run.meta.model, effort: run.meta.effort }).catch((e) => {
            console.warn(`[run ${run.id}] Could not switch the model in the session: ${errorMessage(e)}`);
            return false;
          }));
        if (!live) {
          self.release(run);
        }
      }
      run.pendingSettings = undefined;
      if (!run.chatSession) {
        const history = run.transcript.length > 1 ? run.historyText() : '';
        run.chatSession = await self.openSession(run, { instructions });
        const withHistory = history ? `Conversation so far (for context):\n${history}\n\nNew message:\n${text}` : text;
        prompt = self.withPreamble(run, instructions, withHistory);
      }
      await run.turn(run.chatSession, prompt, false, images);
      if (!run.stopped) {
        run.setStatus('idle');
      }
    });
  }

/** Changes the model, effort, MCP servers or environment of a chat; they apply from the next message. */
export function configureChat(self: RunManager, run: Run, change: Partial<Pick<RunMeta, 'model' | 'effort' | 'servers' | 'environment'>>): void {
    if (run.kind !== 'chat') {
      throw new Error('Only chats can change these settings');
    }
    const m = run.meta;
    const differs = (k: keyof typeof change): boolean => k in change && JSON.stringify(change[k]) !== JSON.stringify(m[k]);
    // A session gets its MCP servers and instructions when it starts.
    if (differs('servers') || differs('environment')) {
      run.pendingSettings = 'restart';
    } else if ((differs('model') || differs('effort')) && run.pendingSettings !== 'restart') {
      run.pendingSettings = 'model';
    }
    Object.assign(m, change);
    self.save(run);
    run.emit();
  }

/** Checkpoints sit before each user message of a chat; returns the position of the one sent at `ts`. */
export function checkpoint(self: RunManager, run: Run, ts: number): number {
    if (run.kind !== 'chat') {
      throw new Error('Only chats have checkpoints');
    }
    const at = run.transcript.findIndex((m) => m.role === 'user' && m.ts === ts);
    if (at < 0) {
      throw new Error('That message is no longer in the chat');
    }
    return at;
  }

/** Back to before the user message sent at `ts`: the rest goes, and the next message starts a new engine session with the remaining history. */
export function restore(self: RunManager, run: Run, ts: number): void {
    const at = self.checkpoint(run, ts);
    if (ACTIVE.includes(run.status)) {
      throw new Error('Stop the chat before restoring a checkpoint');
    }
    self.release(run);
    run.truncate(at);
    self.save(run);
    bus.publish('run', { snapshot: run.snapshot(), reset: true });
  }

/** A new chat with the conversation before the user message sent at `ts`; the sessions tree shows it under this one. */
export function fork(self: RunManager, parent: Run, ts: number): Run {
    const at = self.checkpoint(parent, ts);
    const m = parent.meta;
    const title = `${parent.title.replace(/ \(fork\)$/, '').slice(0, 73)} (fork)`;
    const run = self.create('chat', title, { engine: m.engine, servers: m.servers, aliases: m.aliases, environment: m.environment, model: m.model, effort: m.effort, forkOf: parent.id });
    run.transcript = parent.transcript.slice(0, at).map((msg) => ({ ...msg }));
    copyRunImages(
      parent.id,
      run.id,
      run.transcript.flatMap((msg) => msg.images ?? []),
    );
    run.setStatus('idle');
    self.save(run);
    return run;
  }

/** A message for a run: answers a waiting agent, or wakes a finished run in a new session that gets the transcript as context. */
export async function send(self: RunManager, run: Run, text: string, rawImages: ImageInput[] = []): Promise<void> {
    const how = RunManager.CONTINUE[run.kind];
    // Continuing an archived run brings it back to the tree.
    run.meta.archived = undefined;
    if (run.kind === 'chat') {
      return self.chatSend(run, text, rawImages);
    }
    const images = rawImages.map((i): PromptImage => ({ ...i, path: saveRunImage(run.id, i).path }));
    if (run.busy || !how) {
      run.sendUserMessage(text, images);
      return;
    }
    run.pushUser(text, images);
    run.setStatus(how.status);
    const tasking = run.kind === 'subtask' && !!run.meta.tasking;
    await self.execute(run, async () => {
      const m = run.meta;
      const history = run.historyText();
      const result = [m.outcome && `outcome ${m.outcome}`, m.summary].filter(Boolean).join(': ');
      const session = await self.openSession(run, { agent: tasking ? 'tasker' : how.agent, readOnly: how.readOnly });
      // Portals saved after the run started must reach the new session too.
      const portals = run.kind === 'test' && m.environment ? testPortalsFor(m.environment as TestEnvironment) : [];
      await run.turn(
        session,
        [
          `You are continuing a ${run.kind} session that already ended${m.workItemId ? ` for #${m.workItemId}` : ''}${m.branch ? ` on branch ${m.branch}` : ''}. Your working directory is the same as before: ${m.cwd}.`,
          run.kind === 'test' && m.environment ? environmentRule(m.environment as TestEnvironment) : '',
          result ? `Result so far: ${result}` : '',
          history ? `Conversation so far:\n${history}` : '',
          portals.length ? portalSection(portals).join('\n').trim() : '',
          `New message from the user (do what it asks; call report_status again only if the result changes):\n${text}`,
        ]
          .filter(Boolean)
          .join('\n\n'),
        how.converse,
        images,
      );
      if (tasking && m.workItemId) {
        await self.finishTasking(run, self.areaNamed(m.areaName), m.workItemId);
      }
      if (run.kind === 'test') {
        await self.linkTestPage(run);
      }
    });
  }
