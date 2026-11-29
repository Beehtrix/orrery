import { MonitorIcon, ShieldCheckIcon, SparklesIcon } from "lucide-react";
import { type ReactNode } from "react";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent } from "@/components/ui/card";
import { Switch } from "@/components/ui/switch";
import { cn } from "@/lib/utils";
import { isDemoMode, setDemoMode } from "../../demo/mode";

const DEMO_FACTS: { icon: ReactNode; text: string }[] = [
  {
    icon: <SparklesIcon />,
    text: "Every page shows simulated data, and agents run scripted investigations, implementations, tests and releases.",
  },
  {
    icon: <ShieldCheckIcon />,
    text: "Nothing leaves the browser: no MCP server, Azure DevOps, GitHub or database is called, and your data stays untouched.",
  },
  {
    icon: <MonitorIcon />,
    text: "Only this browser switches. A banner marks the demo, with a feature tour and Exit demo.",
  },
];

export function DemoModeSettings() {
  const demo = isDemoMode();
  return (
    <Card className={cn(demo && "border-violet-500/40")}>
      <CardContent className="flex flex-col gap-5">
        <label className="flex cursor-pointer items-center justify-between gap-6">
          <span className="flex flex-col gap-0.5">
            <span className="flex items-center gap-2 text-sm font-medium">
              Use demo mode {demo && <Badge variant="info">on</Badge>}
            </span>
            <span className="text-xs text-muted-foreground">
              {demo
                ? "Turning it off reloads the app with your real data."
                : "Turning it on reloads the app on the Chat page."}
            </span>
          </span>
          <Switch
            aria-label="Demo mode"
            checked={demo}
            onCheckedChange={(on) => setDemoMode(on)}
          />
        </label>
        <ul className="flex flex-col gap-2.5 border-t pt-4">
          {DEMO_FACTS.map((f) => (
            <li
              key={f.text}
              className="flex items-start gap-2.5 text-sm text-muted-foreground [&>svg]:mt-0.5 [&>svg]:size-4 [&>svg]:shrink-0 [&>svg]:text-violet-500"
            >
              {f.icon}
              {f.text}
            </li>
          ))}
        </ul>
      </CardContent>
    </Card>
  );
}
