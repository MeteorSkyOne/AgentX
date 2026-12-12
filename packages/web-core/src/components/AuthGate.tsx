import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { createApiClient } from "../api/client.ts";
import { useAuthStore } from "../stores/authStore.ts";
import { destroyClientSession, resetClientUserState } from "../stores/sessionLifecycle.ts";

export function AuthGate({ children }: { children: React.ReactNode }) {
  const token = useAuthStore((s) => s.token);
  const user = useAuthStore((s) => s.user);
  const setSession = useAuthStore((s) => s.setSession);
  const queryClient = useQueryClient();

  const [setupToken, setSetupToken] = useState("");
  const [username, setUsername] = useState("admin");
  const [displayName, setDisplayName] = useState("Admin");
  const [orgName, setOrgName] = useState("My Workspace");
  const [password, setPassword] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  const api = createApiClient(() => token);

  const statusQuery = useQuery({
    queryKey: ["auth-status"],
    enabled: !token,
    queryFn: () => api.authStatus(),
  });

  const meQuery = useQuery({
    queryKey: ["auth-me", token],
    enabled: Boolean(token && !user),
    retry: false,
    queryFn: () => api.me(),
  });

  useEffect(() => {
    if (token && meQuery.data?.user) {
      setSession(token, meQuery.data.user);
    }
  }, [token, meQuery.data, setSession]);

  useEffect(() => {
    if (token && meQuery.isError) {
      void destroyClientSession(queryClient);
    }
  }, [token, meQuery.isError, queryClient]);

  if (token) {
    if (!user && meQuery.isLoading) {
      return (
        <div style={{ maxWidth: 360, margin: "80px auto", fontFamily: "system-ui, sans-serif" }}>
          Restoring session...
        </div>
      );
    }
    return <>{children}</>;
  }

  if (statusQuery.isLoading) {
    return (
      <div style={{ maxWidth: 360, margin: "80px auto", fontFamily: "system-ui, sans-serif" }}>
        Loading AgentX...
      </div>
    );
  }

  const needsSetup = statusQuery.data?.needsSetup ?? false;

  return (
    <div style={{ maxWidth: 400, margin: "72px auto", fontFamily: "system-ui, sans-serif" }}>
      <h2>{needsSetup ? "AgentX v2 Initial Setup" : "AgentX v2 Sign In"}</h2>
      {needsSetup && (
        <p style={{ fontSize: 13, color: "#4b5563" }}>
          Enter the setup token printed in your terminal to create the initial administrator.
        </p>
      )}
      <form
        onSubmit={async (e) => {
          e.preventDefault();
          setError(null);
          setSubmitting(true);
          try {
            if (needsSetup) {
              const res = await api.setupAdmin({
                setupToken,
                username,
                displayName,
                password,
                orgName,
              });
              setPassword("");
              setSetupToken("");
              resetClientUserState(queryClient);
              setSession(res.token, res.user, res.org.id);
            } else {
              const res = await api.login(username, password);
              setPassword("");
              resetClientUserState(queryClient);
              setSession(res.token, res.user);
            }
          } catch (err) {
            setError(err instanceof Error ? err.message : String(err));
          } finally {
            setSubmitting(false);
          }
        }}
        style={{ display: "grid", gap: 10 }}
      >
        {needsSetup && (
          <>
            <input
              name="setupToken"
              value={setupToken}
              onChange={(e) => setSetupToken(e.target.value)}
              placeholder="Setup Token"
              required
            />
            <input
              name="orgName"
              value={orgName}
              onChange={(e) => setOrgName(e.target.value)}
              placeholder="Organization Name"
            />
            <input
              name="displayName"
              value={displayName}
              onChange={(e) => setDisplayName(e.target.value)}
              placeholder="Display Name"
            />
          </>
        )}
        <input
          name="username"
          value={username}
          onChange={(e) => setUsername(e.target.value)}
          placeholder="Username"
          required
        />
        <input
          name="password"
          type="password"
          value={password}
          onChange={(e) => setPassword(e.target.value)}
          placeholder="Password (min 6 chars)"
          required
        />
        {error && <div style={{ color: "crimson", fontSize: 13 }}>{error}</div>}
        <button type="submit" disabled={submitting}>
          {needsSetup ? "Create Admin & Start" : "Sign In"}
        </button>
      </form>
    </div>
  );
}
