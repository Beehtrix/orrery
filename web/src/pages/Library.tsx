import {
  BotIcon,
  CircleAlertIcon,
  DownloadIcon,
  InfoIcon,
  PlusIcon,
  SaveIcon,
  SparklesIcon,
  Trash2Icon,
  UploadIcon,
} from "lucide-react";

import { useRef, useState } from "react";
import { EmptyState, PageHeader } from "@/components/layout";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardAction,
  CardContent,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";







import { Textarea } from "@/components/ui/textarea";

import { cn } from "@/lib/utils";
import {
  del,
  download,
  get,
  post,
  put,
  useLoad,
} from "../api";











export interface LibraryFile {
  path: string;
  kind: "agent" | "skill";
  name: string;
  size: number;
}

interface LibraryEntry {
  path: string;
  content: string;
}

/** Reads export bundles (.json), agent files (*.md) and skill files (SKILL.md, named by their front matter). */
async function readLibraryUploads(list: FileList): Promise<LibraryEntry[]> {
  const files: LibraryEntry[] = [];
  for (const f of Array.from(list)) {
    const text = await f.text();
    if (/\.json$/i.test(f.name)) {
      const bundle = JSON.parse(text) as {
        format?: string;
        files?: LibraryEntry[];
      };
      if (bundle.format !== "orrery-library" || !Array.isArray(bundle.files)) {
        throw new Error(`${f.name} is not a Orrery agents and skills export.`);
      }
      files.push(...bundle.files);
    } else if (f.name === "SKILL.md") {
      const name = /^name:\s*["']?([\w.-]+)/m.exec(text)?.[1];
      if (!name) {
        throw new Error(`${f.name} has no "name:" in its front matter.`);
      }
      files.push({ path: `skills/${name}/SKILL.md`, content: text });
    } else if (/\.md$/i.test(f.name)) {
      files.push({ path: `agents/${f.name}`, content: text });
    } else {
      throw new Error(
        `${f.name}: pick .json exports, agent .md files or SKILL.md files.`,
      );
    }
  }

  return files;
}

export function LibraryPage() {
  const list = useLoad<LibraryFile[]>("/api/library");
  const [path, setPath] = useState<string>();
  const [content, setContent] = useState("");
  const [message, setMessage] = useState<string>();
  const [notice, setNotice] = useState<{ text: string; error?: boolean }>();
  const upload = useRef<HTMLInputElement>(null);
  const importFiles = async (selected: FileList): Promise<void> => {
    try {
      const files = await readLibraryUploads(selected);
      const first = await post<{ imported: string[]; skipped: string[] }>(
        "/api/library/import",
        { files },
      );
      let imported = first.imported.length;
      let kept = first.skipped.length;
      if (
        kept &&
        confirm(
          `${kept} already exist:\n${first.skipped.join("\n")}\n\nOverwrite them?`,
        )
      ) {
        const again = await post<{ imported: string[] }>(
          "/api/library/import",
          {
            files: files.filter((f) => first.skipped.includes(f.path)),
            overwrite: true,
          },
        );
        imported += again.imported.length;
        kept -= again.imported.length;
      }
      setNotice({
        text: `Imported ${imported} file${imported === 1 ? "" : "s"}${kept ? `, kept ${kept} existing` : ""}.`,
      });
      list.reload();
      if (path) {
        void open(path);
      }
    } catch (e) {
      setNotice({ text: (e as Error).message, error: true });
    }
  };
  const open = async (p: string): Promise<void> => {
    setPath(p);
    setMessage(undefined);
    setContent(
      (
        await get<{ content: string }>(
          `/api/library/file?path=${encodeURIComponent(p)}`,
        )
      ).content,
    );
  };
  const create = (kind: "agent" | "skill"): void => {
    const name = prompt(
      `${kind === "agent" ? "Agent" : "Skill"} name (letters, digits, -)`,
    )?.trim();
    if (!name || !/^[\w.-]+$/.test(name)) {
      return;
    }
    const p =
      kind === "agent" ? `agents/${name}.agent.md` : `skills/${name}/SKILL.md`;
    setPath(p);
    setContent(
      kind === "agent"
        ? `---\nname: ${name}\ndescription: What this agent does.\ntools: ["read", "search", "execute", "orchestrator/*"]\n---\n\nInstructions...\n`
        : `---\nname: ${name}\ndescription: When to use this skill.\n---\n\n1. Step one\n`,
    );
  };
  return (
    <div className="page">
      <PageHeader
        title="Agents &amp; skills"
        description="Copilot CLI agents (~/.copilot/agents) and skills (~/.copilot/skills) used by work item runs, tests and automations."
        actions={
          <>
            <Button variant="outline" onClick={() => create("agent")}>
              <PlusIcon /> Agent
            </Button>
            <Button variant="outline" onClick={() => create("skill")}>
              <PlusIcon /> Skill
            </Button>
            <Button
              variant="outline"
              onClick={() => upload.current?.click()}
              title="Import an export (.json), agent files (.md) or SKILL.md files"
            >
              <UploadIcon /> Import
            </Button>
            <Button
              variant="outline"
              disabled={!list.data?.length}
              onClick={() =>
                void download("/api/library/export", "agents-and-skills.json")
              }
              title="Download every agent and skill as one JSON file"
            >
              <DownloadIcon /> Export all
            </Button>
            <input
              ref={upload}
              type="file"
              accept=".json,.md"
              multiple
              hidden
              onChange={(e) => {
                const files = e.target.files;
                if (files?.length) {
                  void importFiles(files).finally(() => (e.target.value = ""));
                }
              }}
            />
          </>
        }
      />
      {notice && (
        <Alert variant={notice.error ? "destructive" : "info"}>
          {notice.error ? <CircleAlertIcon /> : <InfoIcon />}
          <AlertDescription>{notice.text}</AlertDescription>
        </Alert>
      )}
      <div className="grid grid-cols-1 items-start gap-5 lg:grid-cols-[18rem_minmax(0,1fr)]">
        <Card className="gap-0 py-2">
          {list.data?.length === 0 && (
            <p className="px-4 py-6 text-center text-sm text-muted-foreground">
              No agents or skills yet.
            </p>
          )}
          {list.data?.map((f) => (
            <Button
              variant="ghost"
              key={f.path}
              className={cn(
                "h-auto w-full justify-start rounded-none px-4 py-2 font-normal",
                f.path === path && "bg-muted font-medium",
              )}
              onClick={() => void open(f.path)}
            >
              {f.kind === "agent" ? (
                <BotIcon className="size-4 shrink-0 text-muted-foreground" />
              ) : (
                <SparklesIcon className="size-4 shrink-0 text-muted-foreground" />
              )}
              <span className="truncate">{f.name}</span>
              <Badge variant="secondary" className="ml-auto">
                {f.kind}
              </Badge>
            </Button>
          ))}
        </Card>
        {path ? (
          <Card>
            <CardHeader>
              <CardTitle className="truncate font-mono text-sm">
                {path}
              </CardTitle>
              <CardAction className="flex gap-2">
                <Button
                  size="sm"
                  onClick={() =>
                    void put("/api/library/file", { path, content })
                      .then(() => (setMessage("Saved"), list.reload()))
                      .catch((e: Error) => setMessage(e.message))
                  }
                >
                  <SaveIcon /> Save
                </Button>
                <Button
                  variant="outline"
                  size="sm"
                  disabled={!list.data?.some((f) => f.path === path)}
                  title="Download this file as an importable JSON export"
                  onClick={() =>
                    void download(
                      `/api/library/export?paths=${encodeURIComponent(path)}`,
                      `${path.split("/").pop() ?? "export"}.json`,
                    )
                  }
                >
                  <DownloadIcon /> Export
                </Button>
                <Button
                  variant="ghost"
                  size="icon-sm"
                  aria-label="Delete"
                  title="Delete"
                  className="text-muted-foreground hover:bg-destructive/10 hover:text-destructive"
                  onClick={() =>
                    confirm(`Delete ${path}?`) &&
                    void del(
                      `/api/library/file?path=${encodeURIComponent(path)}`,
                    ).then(() => (setPath(undefined), list.reload()))
                  }
                >
                  <Trash2Icon />
                </Button>
              </CardAction>
            </CardHeader>
            <CardContent className="flex flex-col gap-3">
              {message && (
                <Alert variant="info">
                  <InfoIcon />
                  <AlertDescription>{message}</AlertDescription>
                </Alert>
              )}
              <Textarea
                className="min-h-[60vh] bg-code font-mono text-xs"
                value={content}
                onChange={(e) => setContent(e.target.value)}
              />
            </CardContent>
          </Card>
        ) : (
          <EmptyState
            icon={<BotIcon />}
            title="Pick an agent or skill"
            description="Select a file on the left to edit it, or create a new agent or skill."
          />
        )}
      </div>
    </div>
  );
}
