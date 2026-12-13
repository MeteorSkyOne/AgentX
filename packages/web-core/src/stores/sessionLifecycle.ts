import type { QueryClient } from "@tanstack/react-query";
import { resetExternalWebPlugins } from "../plugins/externalLoader.ts";
import { useAuthStore } from "./authStore.ts";
import { useNavStore } from "./navStore.ts";
import { useSlotStore } from "./slotStore.ts";
import { useStreamStore } from "./streamStore.ts";
import { emitWebSessionReset } from "./webEventHub.ts";

/**
 * Clears all user-scoped client state and TanStack Query cache when switching accounts.
 */
export function resetClientUserState(queryClient: QueryClient): void {
  resetExternalWebPlugins();
  useSlotStore.getState().setInactivePluginIds([]);
  queryClient.clear();
  useNavStore.getState().reset();
  useStreamStore.getState().reset();
  emitWebSessionReset();
}

/**
 * Full session teardown on logout or expired session: cancels in-flight requests,
 * clears cached query data, resets navigation & stream stores, and clears auth credentials.
 */
export async function destroyClientSession(queryClient: QueryClient): Promise<void> {
  resetExternalWebPlugins();
  useSlotStore.getState().setInactivePluginIds([]);
  await queryClient.cancelQueries();
  queryClient.clear();
  useNavStore.getState().reset();
  useStreamStore.getState().reset();
  useAuthStore.getState().clearSession();
  emitWebSessionReset();
}
