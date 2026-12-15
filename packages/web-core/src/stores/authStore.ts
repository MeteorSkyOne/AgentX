import type { Role, User } from "@agentx/protocol";
import { create } from "zustand";

const TOKEN_STORAGE_KEY = "agentx_v2_token";

function readStoredToken(): string | null {
  try {
    if (typeof localStorage === "undefined") return null;
    return localStorage.getItem(TOKEN_STORAGE_KEY);
  } catch {
    return null;
  }
}

function writeStoredToken(token: string | null): void {
  try {
    if (typeof localStorage === "undefined") return;
    if (token) {
      localStorage.setItem(TOKEN_STORAGE_KEY, token);
    } else {
      localStorage.removeItem(TOKEN_STORAGE_KEY);
    }
  } catch {
    // ignore storage errors in restricted contexts
  }
}

export interface AuthState {
  token: string | null;
  user: User | null;
  orgId: string | null;
  orgRole: Role | null;
  setSession(token: string, user: User, orgId?: string | null, orgRole?: Role | null): void;
  setOrgId(orgId: string | null): void;
  setOrgRole(orgRole: Role | null): void;
  clearSession(): void;
}

export const useAuthStore = create<AuthState>((set) => ({
  token: readStoredToken(),
  user: null,
  orgId: null,
  orgRole: null,
  setSession: (token, user, orgId = null, orgRole = null) => {
    writeStoredToken(token);
    set({ token, user, orgId, orgRole });
  },
  setOrgId: (orgId) =>
    set((state) => ({ orgId, orgRole: state.orgId === orgId ? state.orgRole : null })),
  setOrgRole: (orgRole) => set({ orgRole }),
  clearSession: () => {
    writeStoredToken(null);
    set({ token: null, user: null, orgId: null, orgRole: null });
  },
}));
