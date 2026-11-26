import { settings } from '../../settings.js';
import { errorMessage } from '../../util.js';
import type { ArtifactLink, FieldKey, FieldUpdate, Iteration, TeamMember, Tracker, TrackerArea, WorkItem, WorkItemSnapshot, WorkItemState, WorkItemViewKind } from '../types.js';
import { AdoRestClient, RestWorkItemService } from './rest.js';
import { AdoClient, WorkItemService, adoServerName } from './workItems.js';

const ADO_FIELDS: Record<FieldKey, string> = {
  state: 'System.State',
  assignee: 'System.AssignedTo',
  title: 'System.Title',
  description: 'System.Description',
  originalEstimate: 'Microsoft.VSTS.Scheduling.OriginalEstimate',
  remainingWork: 'Microsoft.VSTS.Scheduling.RemainingWork',
  completedWork: 'Microsoft.VSTS.Scheduling.CompletedWork',
  areaPath: 'System.AreaPath',
  iterationPath: 'System.IterationPath',
};

export function toAdoFields(fields: FieldUpdate): Record<string, string> {
  return Object.fromEntries(Object.entries(fields).flatMap(([k, v]) => (v === undefined ? [] : [[ADO_FIELDS[k as FieldKey], v]])));
}

/** Azure DevOps Boards: REST first (fast), the Azure DevOps MCP server when REST fails (no token, network...). */
export class AzureDevOpsTracker implements Tracker {
  readonly kind = 'azure-devops' as const;
  private readonly rest: AdoRestClient;

  constructor(private readonly area: TrackerArea) {
    this.rest = new AdoRestClient(area);
  }

  private mcp(): WorkItemService {
    const server = adoServerName();
    if (!server) {
      throw new Error('No Azure DevOps MCP server is configured. Add one on the MCP Servers page.');
    }
    return new WorkItemService(new AdoClient(server), this.area);
  }

  private async either<T>(viaRest: (s: RestWorkItemService) => Promise<T>, viaMcp: (s: WorkItemService) => Promise<T>): Promise<T> {
    if (settings.get<boolean>('ado.useRest', true)) {
      try {
        return await viaRest(new RestWorkItemService(this.rest, this.area));
      } catch (e) {
        if (!adoServerName()) {
          throw e;
        }
        console.warn(`Azure DevOps REST failed, using the MCP server: ${errorMessage(e)}`);
      }
    }
    return viaMcp(this.mcp());
  }

  load(view?: WorkItemViewKind, iterationId?: string): Promise<WorkItemSnapshot> {
    return this.either(
      (s) => s.load(view, iterationId),
      (s) => s.load(view, iterationId),
    );
  }

  async item(id: number): Promise<WorkItem | undefined> {
    return (await this.items([id]))[0];
  }

  items(ids: number[]): Promise<WorkItem[]> {
    return this.either(
      (s) => s.items(ids),
      (s) => s.getWorkItems(ids),
    );
  }

  children(id: number): Promise<WorkItem[]> {
    return this.either(
      (s) => s.children(id),
      (s) => s.getChildren(id),
    );
  }

  states(type: string): Promise<WorkItemState[]> {
    return this.either(
      (s) => s.states(type),
      (s) => s.states(type),
    );
  }

  async update(id: number, fields: FieldUpdate): Promise<WorkItem | undefined> {
    const send = (f: FieldUpdate): Promise<WorkItem | undefined> =>
      this.either(
        (s) => s.update(id, toAdoFields(f)),
        (s) => s.update(id, toAdoFields(f)),
      );
    try {
      return await send(fields);
    } catch (e) {
      // InvalidNotEmpty: the process wants Remaining Work empty in the target state; '' clears the field.
      if (fields.remainingWork === '' || !/Remaining Work.*InvalidNotEmpty/i.test(errorMessage(e))) {
        throw e;
      }
      return send({ ...fields, remainingWork: '' });
    }
  }

  createChild(parent: WorkItem, type: string, fields: FieldUpdate): Promise<number> {
    return this.rest.createChild(parent.id, type, toAdoFields({ areaPath: parent.areaPath, iterationPath: parent.iterationPath, ...fields }));
  }

  comments(id: number): Promise<string[]> {
    return this.either(
      (s) => s.comments(id),
      (s) => s.comments(id),
    );
  }

  async addComment(id: number, html: string): Promise<void> {
    await this.either(
      (s) => s.addComment(id, html),
      (s) => s.addComment(id, html),
    );
  }

  async links(id: number): Promise<ArtifactLink[]> {
    try {
      return await this.rest.artifactLinks(id);
    } catch {
      return this.mcp()
        .getArtifactLinks(id)
        .catch(() => []);
    }
  }

  addLink(id: number, url: string, comment: string): Promise<boolean> {
    return this.either(
      (s) => s.addHyperlink(id, url, comment),
      (s) => s.addHyperlink(id, url, comment),
    );
  }

  teamMembers(): Promise<TeamMember[]> {
    return this.rest.teamMembers();
  }

  searchPeople(text: string): Promise<TeamMember[]> {
    return this.rest.searchPeople(text);
  }

  findItems(text: string, limit?: number): Promise<WorkItem[]> {
    return this.rest.searchWorkItems(text, limit);
  }

  me(): Promise<TeamMember | undefined> {
    return this.rest.me();
  }

  burndown(iteration: Iteration): Promise<{ date: string; remaining: number }[]> {
    return this.rest.burndown(iteration);
  }
}
