import type { UserPreferences } from "@agentx/protocol";
import type { QueryClient } from "@tanstack/react-query";
import { createApiClient } from "../../api/client.ts";
import { useAuthStore } from "../../stores/authStore.ts";
import { type ThemeMode, useLayoutStore } from "../../stores/layoutStore.ts";
import { usePreferencesStore } from "../../stores/preferencesStore.ts";

export interface ToggleThemePersistOptions {
  token?: string | null;
  userId?: string | null;
  queryClient?: QueryClient;
}

export async function toggleAndPersistTheme(
  options?: ToggleThemePersistOptions,
): Promise<ThemeMode> {
  const currentTheme = useLayoutStore.getState().theme;
  const nextTheme: ThemeMode = currentTheme === "light" ? "dark" : "light";
  usePreferencesStore.getState().updatePreferences({ theme: nextTheme });

  const token = options?.token !== undefined ? options.token : useAuthStore.getState().token;
  const userId =
    options?.userId !== undefined ? options.userId : (useAuthStore.getState().user?.id ?? null);
  if (!token) return nextTheme;

  const nextPrefs: UserPreferences = {
    ...usePreferencesStore.getState().preferences,
    theme: nextTheme,
  };
  if (options?.queryClient && userId) {
    options.queryClient.setQueryData(["preferences", userId], nextPrefs);
  }

  try {
    const updated = await createApiClient(() => token).updatePreferences(nextPrefs);
    if (
      updated &&
      typeof updated === "object" &&
      !Array.isArray(updated) &&
      "theme" in updated &&
      usePreferencesStore.getState().preferences.theme === nextTheme
    ) {
      usePreferencesStore.getState().setPreferences(updated);
      if (options?.queryClient && userId) {
        options.queryClient.setQueryData(["preferences", userId], updated);
      }
    }
  } catch {
    // Keep optimistic theme locally if persistence fails or is offline
  }

  return nextTheme;
}
