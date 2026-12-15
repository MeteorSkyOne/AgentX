import {
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Input,
  Label,
  Select,
  Textarea,
} from "@agentx/web-core/ui";
import { useEffect, useState } from "react";
import type { RoadmapStage, RoadmapStageStatus } from "../schema.ts";

export interface StageEditDialogProps {
  stage: RoadmapStage | null;
  onClose: () => void;
  onSave: (
    stageId: string,
    patch: { name: string; description: string; status: RoadmapStageStatus },
  ) => void;
}

export function StageEditDialog({ stage, onClose, onSave }: StageEditDialogProps) {
  const [name, setName] = useState(stage?.name ?? "");
  const [description, setDescription] = useState(stage?.description ?? "");
  const [status, setStatus] = useState<RoadmapStageStatus>(stage?.status ?? "active");

  useEffect(() => {
    if (!stage) return;
    setName(stage.name);
    setDescription(stage.description);
    setStatus(stage.status);
  }, [stage]);

  if (!stage) return null;

  return (
    <Dialog
      open={Boolean(stage)}
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogContent data-testid="roadmap-stage-dialog">
        <DialogHeader>
          <DialogTitle>Edit Stage</DialogTitle>
          <DialogDescription>
            Update stage title, description, or completion status.
          </DialogDescription>
        </DialogHeader>
        <form
          className="grid gap-3"
          onSubmit={(e) => {
            e.preventDefault();
            const trimmed = name.trim();
            if (!trimmed) return;
            onSave(stage.id, {
              name: trimmed,
              description: description.trim(),
              status,
            });
            onClose();
          }}
        >
          <div className="grid gap-1.5">
            <Label htmlFor="roadmap-stage-dialog-name">Stage name</Label>
            <Input
              id="roadmap-stage-dialog-name"
              aria-label="Stage name"
              value={name}
              onChange={(e) => setName(e.target.value)}
              required
            />
          </div>
          <div className="grid gap-1.5">
            <Label htmlFor="roadmap-stage-dialog-desc">Stage description</Label>
            <Textarea
              id="roadmap-stage-dialog-desc"
              aria-label="Stage description"
              rows={3}
              value={description}
              onChange={(e) => setDescription(e.target.value)}
            />
          </div>
          <div className="grid gap-1.5">
            <Label htmlFor="roadmap-stage-dialog-status">Stage status</Label>
            <Select
              id="roadmap-stage-dialog-status"
              aria-label="Stage status"
              value={status}
              onChange={(e) => setStatus(e.target.value as RoadmapStageStatus)}
            >
              <option value="active">Active</option>
              <option value="completed">Completed</option>
            </Select>
          </div>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={onClose}>
              Cancel
            </Button>
            <Button type="submit" disabled={!name.trim()}>
              Save stage
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
