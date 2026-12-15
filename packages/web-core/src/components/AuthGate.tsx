import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Bot, LogIn, Sparkles, UserPlus, Zap } from "lucide-react";
import { useEffect, useState } from "react";
import { createApiClient } from "../api/client.ts";
import { useAuthStore } from "../stores/authStore.ts";
import { destroyClientSession, resetClientUserState } from "../stores/sessionLifecycle.ts";
import { Button } from "../ui/button.tsx";
import { Input } from "../ui/input.tsx";
import { Label } from "../ui/label.tsx";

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
        <main className="flex min-h-dvh w-screen items-center justify-center bg-background p-4">
          <div className="rounded-2xl border-2 border-border bg-card px-6 py-4 font-display text-sm font-semibold shadow-chunk">
            Restoring session...
          </div>
        </main>
      );
    }
    return <>{children}</>;
  }

  if (statusQuery.isLoading) {
    return (
      <main className="flex min-h-dvh w-screen items-center justify-center bg-background p-4">
        <div className="rounded-2xl border-2 border-border bg-card px-6 py-4 font-display text-sm font-semibold shadow-chunk">
          Loading AgentX...
        </div>
      </main>
    );
  }

  const statusErrorMessage = statusQuery.isError
    ? statusQuery.error instanceof Error
      ? statusQuery.error.message
      : "Unable to load auth status"
    : null;
  const displayedError = error ?? statusErrorMessage;
  const needsSetup = statusQuery.data?.needsSetup ?? false;

  return (
    <main className="relative flex min-h-dvh w-screen items-center justify-center overflow-hidden bg-background p-4">
      <div
        aria-hidden
        className="pointer-events-none absolute inset-0 opacity-[0.35]"
        style={{
          backgroundImage:
            "radial-gradient(color-mix(in oklch, var(--foreground) 18%, transparent) 1.5px, transparent 1.5px)",
          backgroundSize: "26px 26px",
        }}
      />
      <div
        aria-hidden
        className="pointer-events-none absolute -top-6 left-[12%] hidden h-20 w-20 -rotate-6 items-center justify-center rounded-3xl border-2 border-border bg-secondary shadow-chunk sm:flex"
      >
        <Bot className="h-9 w-9 text-secondary-foreground" />
      </div>
      <div
        aria-hidden
        className="pointer-events-none absolute right-[10%] bottom-[14%] hidden h-16 w-16 rotate-6 items-center justify-center rounded-2xl border-2 border-border bg-accent shadow-chunk sm:flex"
      >
        <Zap className="h-7 w-7 text-accent-foreground" />
      </div>
      <div
        aria-hidden
        className="pointer-events-none absolute top-[18%] right-[16%] hidden h-14 w-14 -rotate-12 items-center justify-center rounded-2xl border-2 border-border bg-primary shadow-chunk-sm md:flex"
      >
        <Sparkles className="h-6 w-6 text-primary-foreground" />
      </div>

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
        className="relative flex w-full max-w-sm flex-col gap-5 rounded-2xl border-2 border-border bg-card p-6 shadow-chunk-xl sm:p-8"
      >
        <div className="flex items-center gap-3">
          <div className="flex h-12 w-12 shrink-0 items-center justify-center rounded-2xl border-2 border-border bg-primary font-display text-lg font-bold text-primary-foreground shadow-chunk-sm">
            AX
          </div>
          <div>
            <h2 className="font-display text-xl font-bold leading-tight">
              {needsSetup ? "AgentX v2 Initial Setup" : "AgentX v2 Sign In"}
            </h2>
            <p className="text-xs font-semibold text-muted-foreground">
              {needsSetup
                ? "Enter the setup token printed in your terminal to create the initial administrator."
                : "Sign in to your workspace"}
            </p>
          </div>
        </div>

        <div className="grid gap-3.5">
          {needsSetup ? (
            <>
              <div className="grid gap-1.5">
                <Label htmlFor="auth-setup-token">Setup Token</Label>
                <Input
                  id="auth-setup-token"
                  name="setupToken"
                  type="password"
                  value={setupToken}
                  onChange={(e) => setSetupToken(e.target.value)}
                  placeholder="Setup Token"
                  autoComplete="one-time-code"
                  required
                />
              </div>
              <div className="grid gap-1.5">
                <Label htmlFor="auth-org-name">Organization Name</Label>
                <Input
                  id="auth-org-name"
                  name="orgName"
                  value={orgName}
                  onChange={(e) => setOrgName(e.target.value)}
                  placeholder="Organization Name"
                />
              </div>
              <div className="grid gap-1.5">
                <Label htmlFor="auth-display-name">Display Name</Label>
                <Input
                  id="auth-display-name"
                  name="displayName"
                  value={displayName}
                  onChange={(e) => setDisplayName(e.target.value)}
                  placeholder="Display Name"
                  autoComplete="name"
                />
              </div>
            </>
          ) : null}

          <div className="grid gap-1.5">
            <Label htmlFor="auth-username">Username</Label>
            <Input
              id="auth-username"
              name="username"
              value={username}
              onChange={(e) => setUsername(e.target.value)}
              placeholder="Username"
              autoComplete="username"
              required
            />
          </div>

          <div className="grid gap-1.5">
            <Label htmlFor="auth-password">Password</Label>
            <Input
              id="auth-password"
              name="password"
              type="password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              placeholder="Password (min 6 chars)"
              autoComplete={needsSetup ? "new-password" : "current-password"}
              required
            />
          </div>
        </div>

        {displayedError ? (
          <div role="alert" className="text-sm font-semibold text-destructive">
            {displayedError}
          </div>
        ) : null}

        <Button type="submit" disabled={submitting} className="w-full gap-2">
          {needsSetup ? <UserPlus className="h-4 w-4" /> : <LogIn className="h-4 w-4" />}
          <span>{needsSetup ? "Create Admin & Start" : "Sign In"}</span>
        </Button>
      </form>
    </main>
  );
}
