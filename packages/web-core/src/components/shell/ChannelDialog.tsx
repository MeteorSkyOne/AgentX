import type { Channel } from "@agentx/protocol";
import { useEffect, useState } from "react";
import { Button } from "../../ui/button.tsx";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "../../ui/dialog.tsx";
import { Input } from "../../ui/input.tsx";
import { Label } from "../../ui/label.tsx";
import { Select } from "../../ui/select.tsx";

export interface ChannelDialogProps {
  open: boolean;
  mode: "create" | "edit";
  channel?: Channel;
  onOpenChange: (open: boolean) => void;
  onCreate?: (data: {
    name: string;
    type: "text" | "forum";
    teamMaxBatches?: number;
    teamMaxRuns?: number;
  }) => Promise<void>;
  onUpdate?: (
    channelId: string,
    patch: { name?: string; settings?: { teamMaxBatches?: number; teamMaxRuns?: number } },
  ) => Promise<void>;
  onArchive?: (channelId: string) => Promise<void>;
}

export function ChannelDialog({
  open,
  mode,
  channel,
  onOpenChange,
  onCreate,
  onUpdate,
  onArchive,
}: ChannelDialogProps) {
  const [name, setName] = useState("");
  const [type, setType] = useState<"text" | "forum">("text");
  const [teamMaxBatches, setTeamMaxBatches] = useState("3");
  const [teamMaxRuns, setTeamMaxRuns] = useState("8");
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    setError(null);
    if (mode === "edit" && channel) {
      setName(channel.name);
      setType(channel.type);
      setTeamMaxBatches(String(channel.settings?.teamMaxBatches ?? 3));
      setTeamMaxRuns(String(channel.settings?.teamMaxRuns ?? 8));
    } else {
      setName("");
      setType("text");
      setTeamMaxBatches("3");
      setTeamMaxRuns("8");
    }
  }, [open, mode, channel]);

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    const trimmed = name.trim();
    if (!trimmed) {
      setError("Channel name is required");
      return;
    }
    const batches = Number.parseInt(teamMaxBatches, 10);
    const runs = Number.parseInt(teamMaxRuns, 10);
    if (!Number.isFinite(batches) || batches < 1 || !Number.isFinite(runs) || runs < 1) {
      setError("Team budgets must be positive whole numbers");
      return;
    }
    setPending(true);
    setError(null);
    try {
      if (mode === "create" && onCreate) {
        await onCreate({
          name: trimmed,
          type,
          teamMaxBatches: batches,
          teamMaxRuns: runs,
        });
      } else if (channel && onUpdate) {
        await onUpdate(channel.id, {
          name: trimmed,
          settings: { teamMaxBatches: batches, teamMaxRuns: runs },
        });
      }
      onOpenChange(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to save channel");
    } finally {
      setPending(false);
    }
  }

  async function handleArchive() {
    if (!channel || !onArchive) return;
    setPending(true);
    setError(null);
    try {
      await onArchive(channel.id);
      onOpenChange(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to archive channel");
    } finally {
      setPending(false);
    }
  }

  return (
    <Dialog open={open} onOpenChange={(next) => !pending && onOpenChange(next)}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>{mode === "create" ? "Create channel" : "Channel settings"}</DialogTitle>
          <DialogDescription>
            {mode === "create"
              ? "Add a text chat channel or a forum channel for threaded discussions."
              : "Rename this channel or configure multi-agent team discussion budgets."}
          </DialogDescription>
        </DialogHeader>

        <form noValidate onSubmit={(e) => void handleSubmit(e)} className="grid gap-3">
          <div className="grid gap-1.5">
            <Label htmlFor="channel-dialog-name">Channel name</Label>
            <Input
              id="channel-dialog-name"
              aria-label="Channel name"
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="e.g. engineering"
              required
            />
          </div>

          {mode === "create" ? (
            <div className="grid gap-1.5">
              <Label htmlFor="channel-dialog-type">Channel type</Label>
              <Select
                id="channel-dialog-type"
                aria-label="Channel type"
                value={type}
                onChange={(e) => setType(e.target.value === "forum" ? "forum" : "text")}
              >
                <option value="text">Text Channel (#)</option>
                <option value="forum">Forum Channel (Threads)</option>
              </Select>
            </div>
          ) : null}

          <div className="grid grid-cols-2 gap-3">
            <div className="grid gap-1.5">
              <Label htmlFor="channel-dialog-batches">Team discussion rounds</Label>
              <Input
                id="channel-dialog-batches"
                aria-label="Team discussion rounds"
                type="number"
                min={1}
                max={20}
                value={teamMaxBatches}
                onChange={(e) => setTeamMaxBatches(e.target.value)}
              />
            </div>
            <div className="grid gap-1.5">
              <Label htmlFor="channel-dialog-runs">Team agent run budget</Label>
              <Input
                id="channel-dialog-runs"
                aria-label="Team agent run budget"
                type="number"
                min={1}
                max={50}
                value={teamMaxRuns}
                onChange={(e) => setTeamMaxRuns(e.target.value)}
              />
            </div>
          </div>

          {error ? (
            <p role="alert" className="text-sm text-destructive">
              {error}
            </p>
          ) : null}

          <DialogFooter className="gap-2">
            {mode === "edit" && channel ? (
              <Button
                type="button"
                variant="destructive"
                className="mr-auto"
                disabled={pending}
                onClick={() => void handleArchive()}
              >
                Archive channel
              </Button>
            ) : null}
            <Button
              type="button"
              variant="outline"
              disabled={pending}
              onClick={() => onOpenChange(false)}
            >
              Cancel
            </Button>
            <Button type="submit" disabled={pending || !name.trim()}>
              {mode === "create" ? "Create channel" : "Save channel"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
