import {
  BanIcon,
  CheckCircle2Icon,
  CopyIcon,
  GitPullRequestIcon,
  SendIcon,
  TimerIcon,
} from "lucide-react";
import { useEffect, useState } from "react";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Spinner } from "@/components/ui/spinner";
import { Textarea } from "@/components/ui/textarea";
import { post, put, timeAgo } from "../../api";
import { Deployment, ENV_NAME, useNow } from "./shared";

/** Full release announcement: editable title and text, who gets tagged, and the auto-send countdown. */
export function AnnouncementEditor({
  d,
  onChanged,
  onDone,
}: {
  d: Deployment;
  onChanged: (d: Deployment) => void;
  onDone?: () => void;
}) {
  const a = d.draft;
  const [title, setTitle] = useState(a.title);
  const [text, setText] = useState(a.text);
  const [dirty, setDirty] = useState(false);
  const [busy, setBusy] = useState<"send" | "skip">();
  const [error, setError] = useState<string>();
  const now = useNow(a.status === "pending");
  useEffect(() => {
    if (!dirty) {
      setTitle(a.title);
      setText(a.text);
    }
  }, [a.title, a.text, dirty]);

  const edit = (patch: { title?: string; text?: string }): void => {
    if (patch.title !== undefined) {
      setTitle(patch.title);
    }
    if (patch.text !== undefined) {
      setText(patch.text);
    }
    if (!dirty) {
      setDirty(true);
      // The first edit stops the countdown on the server.
      if (a.status === "pending") {
        void put<Deployment>(`/api/deploy/${d.id}/announcement`, {
          title: patch.title ?? title,
          text: patch.text ?? text,
        })
          .then(onChanged)
          .catch((e: Error) => setError(e.message));
      }
    }
  };
  const run = async (kind: "send" | "skip"): Promise<void> => {
    setBusy(kind);
    setError(undefined);
    try {
      const next =
        kind === "send"
          ? await post<Deployment>(`/api/deploy/${d.id}/announcement/send`, {
              title,
              text,
            })
          : await post<Deployment>(`/api/deploy/${d.id}/announcement/skip`);
      setDirty(false);
      onChanged(next);
      if (next.draft.status === "failed") {
        setError(next.draft.error ?? "Could not post the announcement.");
      } else {
        onDone?.();
      }
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(undefined);
    }
  };
  const seconds =
    a.status === "pending" && a.sendAt
      ? Math.max(0, Math.ceil((a.sendAt - now) / 1000))
      : undefined;
  const tagged = a.people.filter((p) => text.includes(`@${p.name}`));
  return (
    <div className="flex flex-col gap-3">
      {seconds !== undefined && (
        <Alert variant="info">
          <TimerIcon />
          <AlertDescription>
            Sending to the team chat in {seconds} s. Edit the message to pause, or
            choose an action below.
          </AlertDescription>
        </Alert>
      )}
      {a.status === "held" && d.announcement && (
        <p className="text-xs text-muted-foreground">
          Auto-send paused. Send it when ready.
        </p>
      )}
      {a.status === "sent" && (
        <p className="flex items-center gap-1.5 text-xs text-emerald-600 dark:text-emerald-300">
          <CheckCircle2Icon className="size-3.5" /> Posted to the team chat{" "}
          {timeAgo(a.sentAt)}.
        </p>
      )}
      {a.status === "skipped" && (
        <p className="text-xs text-muted-foreground">
          Not sent. You can still send it.
        </p>
      )}
      {(error || (a.status === "failed" && a.error)) && (
        <Alert variant="destructive">
          <AlertDescription>{error ?? a.error}</AlertDescription>
        </Alert>
      )}
      <label className="flex flex-col gap-1 text-xs font-medium text-muted-foreground">
        Title
        <Input
          value={title}
          onChange={(e) => edit({ title: e.target.value })}
        />
      </label>
      <label className="flex flex-col gap-1 text-xs font-medium text-muted-foreground">
        Message
        <Textarea
          className="min-h-32 font-mono text-xs"
          value={text}
          onChange={(e) => edit({ text: e.target.value })}
        />
      </label>
      {a.people.length > 0 && (
        <div className="flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
          Tagged:
          {a.people.map((p) => (
            <Badge
              key={p.name}
              variant={tagged.includes(p) && p.email ? "info" : "outline"}
              title={
                p.email
                  ? `${p.email}${tagged.includes(p) ? "" : " (write @" + p.name + " to tag)"}`
                  : "No Teams account found: shown as plain text"
              }
            >
              @{p.name}
              {!p.email && " (no account)"}
            </Badge>
          ))}
        </div>
      )}
      <div className="flex flex-wrap gap-2">
        <Button
          size="sm"
          variant={a.status === "sent" ? "outline" : "default"}
          disabled={!!busy}
          onClick={() =>
            (a.status !== "sent" ||
              confirm("This message was already sent. Send it again?")) &&
            void run("send")
          }
        >
          {busy === "send" ? <Spinner /> : <SendIcon />}{" "}
          {a.status === "failed"
            ? "Retry"
            : a.status === "sent"
              ? "Send again"
              : "Send now"}
        </Button>
        {a.status !== "skipped" && a.status !== "sent" && d.announcement && (
          <Button
            size="sm"
            variant="outline"
            disabled={!!busy}
            onClick={() => void run("skip")}
          >
            {busy === "skip" ? <Spinner /> : <BanIcon />} Don't send
          </Button>
        )}
        <Button
          size="sm"
          variant="ghost"
          onClick={() =>
            void navigator.clipboard.writeText(`${title}\n${text}`)
          }
        >
          <CopyIcon /> Copy
        </Button>
      </div>
    </div>
  );
}

/** Pops up anywhere in the app when a release PR is ready and its announcement is counting down. */
export function AnnouncementDialog({
  items,
  onChanged,
  navigate,
}: {
  items: Deployment[];
  onChanged: () => void;
  navigate: (p: string) => void;
}) {
  const [dismissed, setDismissed] = useState<Set<string>>(new Set());
  const d = items.find(
    (x) => x.announcement?.status === "pending" && !dismissed.has(x.id),
  );
  const [shown, setShown] = useState<string>();
  // Keep the dialog on the same deployment while the user edits (the status turns to held).
  const current =
    items.find(
      (x) =>
        x.id === shown &&
        x.announcement &&
        x.announcement.status !== "sent" &&
        x.announcement.status !== "skipped" &&
        !dismissed.has(x.id),
    ) ?? d;
  useEffect(() => {
    if (current && current.id !== shown) {
      setShown(current.id);
    }
  }, [current, shown]);
  const close = (): void => {
    if (current) {
      setDismissed(new Set(dismissed).add(current.id));
    }
  };
  return (
    <Dialog open={!!current} onOpenChange={(open) => !open && close()}>
      {current && (
        <DialogContent>
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              <GitPullRequestIcon className="size-5 text-primary" /> Release PR
              ready: announce it
            </DialogTitle>
            <DialogDescription>
              {current.component} {current.releaseTag} to{" "}
              {ENV_NAME[current.env].toLowerCase()}. This message goes to the
              team chat channels that picked release announcements.{" "}
              <Button
                variant="link"
                className="h-auto p-0"
                onClick={() => (
                  close(),
                  navigate(`/deployments/${current.id}`)
                )}
              >
                Open the deployment
              </Button>
            </DialogDescription>
          </DialogHeader>
          <AnnouncementEditor
            d={current}
            onChanged={onChanged}
            onDone={close}
          />
        </DialogContent>
      )}
    </Dialog>
  );
}
