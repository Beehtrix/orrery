import { BellIcon } from "lucide-react";
import { useState } from "react";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardAction,
  CardContent,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { Checkbox } from "@/components/ui/checkbox";
import {
  NOTIFICATION_KINDS,
  setNotificationEnabled,
  testNotification,
  useNotificationPrefs,
} from "@/lib/notifications";

export function NotificationSettings() {
  const prefs = useNotificationPrefs();
  const supported = typeof Notification !== "undefined";
  const [permission, setPermission] = useState(
    supported ? Notification.permission : "denied",
  );
  const [testResult, setTestResult] = useState<string>();
  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          <BellIcon className="size-4 text-muted-foreground" /> Browser
          notifications
        </CardTitle>
        <CardAction className="flex gap-2">
          {permission === "default" && (
            <Button
              variant="outline"
              size="sm"
              onClick={() =>
                void Notification.requestPermission().then(setPermission)
              }
            >
              <BellIcon /> Allow notifications
            </Button>
          )}
          {supported && (
            <Button
              variant="outline"
              size="sm"
              onClick={() => void testNotification().then(setTestResult)}
            >
              Send a test
            </Button>
          )}
        </CardAction>
      </CardHeader>
      <CardContent className="flex flex-col gap-3">
        {permission === "denied" && (
          <Alert variant="destructive">
            <AlertDescription>
              {supported
                ? "Notifications are blocked for this site. Allow them in the browser site settings."
                : "This browser does not support notifications."}
            </AlertDescription>
          </Alert>
        )}
        {testResult && (
          <Alert variant="info">
            <AlertDescription>{testResult}</AlertDescription>
          </Alert>
        )}
        {NOTIFICATION_KINDS.map((k) => (
          <label key={k.kind} className="flex items-start gap-2 text-sm">
            <Checkbox
              className="mt-0.5"
              checked={prefs[k.kind]}
              onCheckedChange={(v) =>
                setNotificationEnabled(k.kind, v === true)
              }
            />
            <span className="flex flex-col">
              {k.label}
              <span className="text-xs text-muted-foreground">{k.hint}</span>
            </span>
          </label>
        ))}
      </CardContent>
    </Card>
  );
}
