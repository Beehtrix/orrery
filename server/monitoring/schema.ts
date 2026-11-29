import { z } from 'zod';

const str = z.string();
const opt = z.string().optional();

/** Shape the monitoring agent must submit through `submit_report`; missing optional lists default to empty. */
export const reportShape = {
  overallStatus: z.enum(['healthy', 'degraded', 'incident']),
  summary: str.describe('Executive summary in Markdown: what happened, impact, what needs attention first.'),
  services: z
    .array(
      z.object({
        service: str,
        env: str,
        status: z.enum(['ok', 'warning', 'error', 'unknown']),
        errorCount: z.number().optional(),
        errorChange: opt.describe('Change vs the previous window of the same length, e.g. "+35%".'),
        p95LatencyMs: z.number().optional(),
        latencyChange: opt,
        notes: opt,
      }),
    )
    .default([]),
  findings: z
    .array(
      z.object({
        id: str.describe('Short stable id, e.g. F1, F2.'),
        title: str,
        service: str,
        env: str,
        severity: z.enum(['critical', 'high', 'medium', 'low', 'info']),
        category: z.enum(['error', 'incident', 'performance', 'data', 'infrastructure']),
        occurrences: z.number().optional(),
        firstSeen: opt,
        lastSeen: opt,
        description: str,
        evidence: z.array(str).default([]).describe('Log queries, error messages, trace ids, SQL used.'),
        logs: z
          .array(
            z.object({
              timestamp: opt.describe('ISO 8601 UTC.'),
              service: opt,
              env: opt,
              status: opt,
              message: str,
              correlationId: opt.describe('From @CorrelationId, @correlation.id or "CorrelationId=" in the message.'),
              traceId: opt,
            }),
          )
          .default([])
          .describe('Up to 5 representative log lines of this finding, each with its correlation id.'),
        rootCause: opt,
        dataAnalysis: opt.describe('What the database showed: anomalies, inconsistent or corrupted records.'),
        fixType: z.enum(['code', 'data', 'config', 'infra', 'none', 'unknown']),
        proposedFix: opt,
        dataFixScript: z
          .object({ server: opt, database: opt, script: str, rollback: opt, notes: opt })
          .optional()
          .describe('Only for data fixes: idempotent SQL with a WHERE clause scoped to the affected rows. Never executed by the app.'),
        codeFix: z
          .object({
            repository: str.describe('owner/repo on GitHub, or the Azure DevOps repo URL.'),
            files: z.array(str).default([]),
            description: str,
            patch: opt.describe('Optional unified diff of the suggested change.'),
          })
          .optional(),
        links: z.array(str).default([]),
      }),
    )
    .default([]),
  performance: z.array(z.object({ service: str, env: str, metric: str, current: str, baseline: str, change: str, host: opt, notes: opt })).default([]),
  incidents: z.array(z.object({ id: str, title: str, severity: opt, status: opt, url: opt })).default([]),
  recommendations: z.array(str).default([]),
  repositories: z
    .array(z.object({ service: str, repository: str.describe('owner/repo') }))
    .default([])
    .describe('The repository you used for each service.'),
  dependabot: z
    .array(
      z.object({
        service: opt,
        repository: str,
        number: z.number().int(),
        title: str,
        url: str,
        package: opt,
        fromVersion: opt,
        toVersion: opt,
        updateType: z.enum(['major', 'minor', 'patch', 'unknown']).default('unknown'),
        security: z.boolean().default(false).describe('True when the PR fixes a security advisory.'),
        checks: z.enum(['passing', 'failing', 'pending', 'none', 'unknown']).default('unknown'),
        mergeable: z.enum(['clean', 'conflicts', 'blocked', 'unknown']).default('unknown'),
        review: z.enum(['approved', 'changes_requested', 'required', 'none', 'unknown']).default('unknown'),
        ready: z.boolean().describe('Open, not draft, checks passing and no conflicts: can be merged once approved.'),
        createdAt: opt,
        ageDays: z.number().optional(),
        notes: opt,
      }),
    )
    .default([])
    .describe('Every open Dependabot pull request of the service repositories.'),
  vulnerabilities: z
    .array(
      z.object({
        service: opt,
        repository: opt,
        project: str.describe('Snyk project name.'),
        target: opt.describe('Snyk project target, e.g. Acme_Billing_Api_Code.'),
        projectUrl: opt,
        lastTested: opt,
        critical: z.number().int().default(0),
        high: z.number().int().default(0),
        medium: z.number().int().default(0),
        low: z.number().int().default(0),
        issues: z
          .array(
            z.object({
              id: str,
              title: str,
              severity: z.enum(['critical', 'high', 'medium', 'low']),
              package: opt,
              version: opt,
              fixedIn: opt,
              fixable: z.boolean().default(false),
              type: opt,
              cve: opt.describe('CVE ids, comma-separated.'),
              cwe: opt.describe('CWE ids, comma-separated.'),
              score: z.number().optional().describe('Snyk risk score.'),
              product: opt.describe('Snyk Open Source, Snyk Code, Snyk IaC or Snyk Container.'),
              introduced: opt.describe('When Snyk first found the issue (ISO).'),
              exploitMaturity: opt,
              cvss: z.number().optional(),
              url: opt,
              dependabotPr: z.number().int().optional().describe('Number of the open Dependabot PR that fixes it, if any.'),
            }),
          )
          .default([]),
      }),
    )
    .default([])
    .describe('One entry per Snyk project of the service repositories.'),
  securitySummary: opt.describe('Markdown: what needs action in dependencies and vulnerabilities, or why it could not be checked.'),
};

export const reportSchema = z.object(reportShape);
