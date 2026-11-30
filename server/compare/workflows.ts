import type { TaskSpec, WorkflowId } from './types.js';

/** Pinned, so a comparison repeated later runs the same framework. Checked by running them (November 2026). */
const SPECKIT = 'v1.4.5';
const OPENSPEC = '2.2.0';

export interface Workflow {
  label: string;
  /** Scaffolds the framework in the checkout; runs before the candidate's clock starts. */
  setup: (engine: string) => string | undefined;
  /** Steps after the task was given, in order, in the same session. */
  phases: (engine: string) => { name: string; prompt: string }[];
  /** Folders and files of the framework: left out of the diff and hidden from the judge. A trailing * matches any name. */
  artifacts: string[];
}

const SPECKIT_FILES: Record<string, (step: string) => string> = {
  claude: (s) => `.claude/skills/speckit-${s}/SKILL.md`,
  copilot: (s) => `.github/skills/speckit-${s}/SKILL.md`,
  codex: (s) => `.agents/skills/speckit-${s}/SKILL.md`,
  gemini: (s) => `.gemini/commands/speckit.${s}.toml`,
};

// The steps are read from their files, so the same prompt works whether or not an engine loads skills over ACP.
const speckitStep = (engine: string, step: string, input: string): { name: string; prompt: string } => ({
  name: `speckit ${step}`,
  prompt: `Spec Kit step "${step}": read ${SPECKIT_FILES[engine](step)} and follow it exactly, with this as its arguments: ${input} Do not start another step, do not switch branches and do not ask questions.`,
});

const openspecCli = `OPENSPEC_TELEMETRY=0 npx -y @fission-ai/openspec@${OPENSPEC}`;

const BUILTIN: Record<'speckit' | 'openspec', Workflow> = {
  speckit: {
    label: 'Spec Kit',
    setup: (engine) =>
      `uvx --from git+https://github.com/github/spec-kit.git@${SPECKIT} specify init --here --force --non-interactive --integration ${engine} --script sh --ignore-agent-tools`,
    phases: (engine) => [
      speckitStep(engine, 'specify', 'the task given above.'),
      speckitStep(engine, 'plan', 'use the existing stack and conventions of this repository.'),
      speckitStep(engine, 'tasks', 'none.'),
      speckitStep(engine, 'implement', 'implement every task.'),
    ],
    artifacts: ['.specify', 'specs', '.claude/skills/speckit-*', '.github/skills/speckit-*', '.agents/skills/speckit-*', '.gemini/commands/speckit.*'],
  },
  openspec: {
    label: 'OpenSpec',
    // Without tools: its skills go to the home folder of the machine, where the candidates without OpenSpec would see them.
    setup: () => `${openspecCli} init --tools none --force --no-animation .`,
    phases: () => [
      {
        name: 'openspec propose',
        prompt: `Use OpenSpec through its command line (\`${openspecCli}\`). Create a change with \`new change <name>\`, then follow \`status --change <name> --json\`: for each planning artifact it needs, run \`instructions <artifact> --change <name>\` and write the artifact as told. Stop when planning is complete; do not change code yet.`,
      },
      {
        name: 'openspec apply',
        prompt: `Run \`${openspecCli} instructions apply --change <name>\` for the change you planned, implement every task it lists and tick them off. Then run \`validate <name>\`. Do not archive the change.`,
      },
    ],
    artifacts: ['openspec'],
  },
};

export function workflowOf(id: WorkflowId | undefined, task: Pick<TaskSpec, 'customWorkflow'>): Workflow | undefined {
  if (!id || id === 'none') {
    return undefined;
  }
  if (id === 'custom') {
    const c = task.customWorkflow;
    return (
      c && { label: c.name, setup: () => c.setup, phases: () => c.phases.map((prompt, i) => ({ name: `${c.name} ${i + 1}`, prompt })), artifacts: c.artifacts }
    );
  }
  return BUILTIN[id];
}

/** Why a workflow cannot be used with an engine, or undefined when it can. */
export function workflowProblem(id: WorkflowId | undefined, engine: string): string | undefined {
  return id === 'speckit' && !SPECKIT_FILES[engine] ? `Spec Kit works with ${Object.keys(SPECKIT_FILES).join(', ')}, not with ${engine}.` : undefined;
}

export const WORKFLOWS: { id: WorkflowId; label: string; version?: string }[] = [
  { id: 'none', label: 'No framework' },
  { id: 'speckit', label: 'Spec Kit', version: SPECKIT },
  { id: 'openspec', label: 'OpenSpec', version: OPENSPEC },
  { id: 'custom', label: 'My own framework' },
];
