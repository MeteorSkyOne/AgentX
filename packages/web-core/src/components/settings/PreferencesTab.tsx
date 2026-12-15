import type { Organization, Project, User, UserPreferences } from "@agentx/protocol";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { LogOut } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { createApiClient } from "../../api/client.ts";
import { useAuthStore } from "../../stores/authStore.ts";
import { usePreferencesStore } from "../../stores/preferencesStore.ts";
import { Button } from "../../ui/button.tsx";
import { Label } from "../../ui/label.tsx";
import { Select } from "../../ui/select.tsx";
import { Switch } from "../../ui/switch.tsx";

export interface PreferencesTabProps {
  user: User | null;
  organization?: Organization;
  project?: Project;
  onSignOut: () => void | Promise<void>;
}

export function PreferencesTab({ user, organization, project, onSignOut }: PreferencesTabProps) {
  const token = useAuthStore((s) => s.token);
  const userId = user?.id ?? null;
  const queryClient = useQueryClient();
  const api = useMemo(() => createApiClient(() => token), [token]);

  const preferences = usePreferencesStore((s) => s.preferences);
  const setPreferences = usePreferencesStore((s) => s.setPreferences);
  const updatePreferencesLocal = usePreferencesStore((s) => s.updatePreferences);
  const [error, setError] = useState<string | null>(null);

  const prefsQuery = useQuery({
    queryKey: ["preferences", userId],
    enabled: Boolean(token && userId),
    queryFn: () => api.preferences(),
  });

  useEffect(() => {
    if (prefsQuery.data) {
      setPreferences(prefsQuery.data);
      if (typeof document !== "undefined") {
        document.documentElement.dataset.density = prefsQuery.data.density;
      }
    }
  }, [prefsQuery.data, setPreferences]);

  const saveMut = useMutation({
    mutationFn: (patch: Partial<UserPreferences>) => {
      const merged = { ...usePreferencesStore.getState().preferences, ...patch };
      return api.updatePreferences(merged);
    },
    onMutate: (patch) => {
      setError(null);
      updatePreferencesLocal(patch);
      if (patch.density && typeof document !== "undefined") {
        document.documentElement.dataset.density = patch.density;
      }
    },
    onSuccess: (updated) => {
      setPreferences(updated);
      queryClient.setQueryData(["preferences", userId], updated);
      if (typeof document !== "undefined") {
        document.documentElement.dataset.density = updated.density;
      }
    },
    onError: (err) => {
      setError(err instanceof Error ? err.message : "Failed to save preferences");
      void queryClient.invalidateQueries({ queryKey: ["preferences", userId] });
    },
  });

  return (
    <div className="space-y-4">
      <div className="grid gap-2 rounded-xl border-2 border-border bg-muted/30 p-3 text-sm">
        <div className="flex items-center justify-between gap-4">
          <span className="text-muted-foreground">User</span>
          <span className="truncate font-semibold">
            {user?.displayName ?? user?.username ?? "Unknown"}
          </span>
        </div>
        <div className="flex items-center justify-between gap-4">
          <span className="text-muted-foreground">Organization</span>
          <span className="truncate font-semibold">{organization?.name ?? "None"}</span>
        </div>
        <div className="flex items-center justify-between gap-4">
          <span className="text-muted-foreground">Project</span>
          <span className="truncate font-semibold">{project?.name ?? "None"}</span>
        </div>
      </div>

      <div className="grid gap-3 rounded-xl border-2 border-border bg-card p-3">
        <div>
          <h3 className="font-display text-sm font-bold">Appearance</h3>
          <p className="text-xs text-muted-foreground">
            {saveMut.isPending ? "Saving..." : "Theme and message layout density"}
          </p>
        </div>

        <div className="grid grid-cols-2 gap-3">
          <div className="grid gap-1.5">
            <Label htmlFor="pref-theme" className="text-xs">
              Theme
            </Label>
            <Select
              id="pref-theme"
              aria-label="Theme"
              value={preferences.theme}
              disabled={prefsQuery.isLoading}
              onChange={(e) =>
                saveMut.mutate({ theme: e.target.value as UserPreferences["theme"] })
              }
            >
              <option value="dark">Dark</option>
              <option value="light">Light</option>
              <option value="system">System</option>
            </Select>
          </div>

          <div className="grid gap-1.5">
            <Label htmlFor="pref-density" className="text-xs">
              Density
            </Label>
            <Select
              id="pref-density"
              aria-label="Density"
              value={preferences.density}
              disabled={prefsQuery.isLoading}
              onChange={(e) =>
                saveMut.mutate({ density: e.target.value as UserPreferences["density"] })
              }
            >
              <option value="comfortable">Comfortable</option>
              <option value="compact">Compact</option>
            </Select>
          </div>
        </div>

        <label
          htmlFor="pref-hide-avatars"
          className="flex items-center justify-between gap-4 text-sm"
        >
          <span>Hide avatars</span>
          <Switch
            id="pref-hide-avatars"
            checked={preferences.hideAvatars}
            disabled={prefsQuery.isLoading}
            aria-label="Hide avatars"
            onCheckedChange={(checked) => saveMut.mutate({ hideAvatars: checked })}
          />
        </label>
      </div>

      <div className="grid gap-3 rounded-xl border-2 border-border bg-card p-3">
        <div>
          <h3 className="font-display text-sm font-bold">Message Metrics</h3>
          <p className="text-xs text-muted-foreground">Shown under agent replies</p>
        </div>

        <label htmlFor="pref-show-ttft" className="flex items-center justify-between gap-4 text-sm">
          <span>Show TTFT</span>
          <Switch
            id="pref-show-ttft"
            checked={preferences.showTtft}
            disabled={prefsQuery.isLoading}
            aria-label="Show TTFT"
            onCheckedChange={(checked) => saveMut.mutate({ showTtft: checked })}
          />
        </label>

        <label htmlFor="pref-show-tps" className="flex items-center justify-between gap-4 text-sm">
          <span>Show TPS</span>
          <Switch
            id="pref-show-tps"
            checked={preferences.showTps}
            disabled={prefsQuery.isLoading}
            aria-label="Show TPS"
            onCheckedChange={(checked) => saveMut.mutate({ showTps: checked })}
          />
        </label>
      </div>

      {error ? (
        <p role="alert" className="text-xs font-medium text-destructive">
          {error}
        </p>
      ) : null}

      <div className="flex justify-end pt-1">
        <Button type="button" variant="destructive" size="sm" onClick={() => void onSignOut()}>
          <LogOut className="h-4 w-4" />
          Sign Out
        </Button>
      </div>
    </div>
  );
}
