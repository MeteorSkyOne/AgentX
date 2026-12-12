import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { createApiClient } from "./api/client.ts";
import { AppShell } from "./components/AppShell.tsx";
import { registerBuiltinPluginSlots } from "./components/NotesPluginView.tsx";
import { useAuthStore } from "./stores/authStore.ts";

const queryClient = new QueryClient();

function RootApp() {
  const token = useAuthStore((s) => s.token);
  const setSession = useAuthStore((s) => s.setSession);
  const [username, setUsername] = useState("admin");
  const [password, setPassword] = useState("");
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const dispose = registerBuiltinPluginSlots();
    return () => {
      void dispose();
    };
  }, []);

  if (!token) {
    const api = createApiClient(() => null);
    return (
      <div style={{ maxWidth: 360, margin: "80px auto", fontFamily: "system-ui, sans-serif" }}>
        <h2>AgentX v2 Login</h2>
        <form
          onSubmit={async (e) => {
            e.preventDefault();
            setError(null);
            try {
              const res = await api.login(username, password);
              setSession(res.token, res.user);
            } catch (err) {
              setError(err instanceof Error ? err.message : String(err));
            }
          }}
          style={{ display: "grid", gap: 10 }}
        >
          <input
            value={username}
            onChange={(e) => setUsername(e.target.value)}
            placeholder="Username"
          />
          <input
            type="password"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            placeholder="Password"
          />
          {error && <div style={{ color: "crimson", fontSize: 13 }}>{error}</div>}
          <button type="submit">Sign In</button>
        </form>
      </div>
    );
  }

  return <AppShell />;
}

const el = document.getElementById("root");
if (el) {
  createRoot(el).render(
    <QueryClientProvider client={queryClient}>
      <RootApp />
    </QueryClientProvider>,
  );
}
