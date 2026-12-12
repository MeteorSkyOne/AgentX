import type { User } from "@agentx/protocol";
import { create } from "zustand";

export interface AuthState {
  token: string | null;
  user: User | null;
  orgId: string | null;
  setSession(token: string, user: User, orgId?: string | null): void;
  setOrgId(orgId: string | null): void;
  clearSession(): void;
}

export const useAuthStore = create<AuthState>((set) => ({
  token: null,
  user: null,
  orgId: null,
  setSession: (token, user, orgId = null) => set({ token, user, orgId }),
  setOrgId: (orgId) => set({ orgId }),
  clearSession: () => set({ token: null, user: null, orgId: null }),
}));
