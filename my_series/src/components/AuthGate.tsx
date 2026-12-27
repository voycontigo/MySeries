import { useCallback, useEffect, useState, type FormEvent, type ReactNode } from "react";
import { Clapperboard, Loader2 } from "lucide-react";

import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { AUTH_REQUIRED_EVENT, syncWithPostgres } from "@/lib/library";

type Me = { authenticated: boolean; needsSetup: boolean; canSetup: boolean; ingress: boolean };
type State = "loading" | "offline" | Me;

export function AuthGate({ children }: { children: ReactNode }) {
  const [state, setState] = useState<State>("loading");

  const refresh = useCallback(async () => {
    try {
      const res = await fetch("./api/auth/me");
      if (!res.ok) throw new Error(String(res.status));
      setState((await res.json()) as Me);
    } catch {
      // Sin conexión: se muestra la copia local que ya hay en este dispositivo.
      setState((s) => (typeof s === "object" ? s : "offline"));
    }
  }, []);

  useEffect(() => {
    void refresh();
    const onRequired = () => void refresh();
    window.addEventListener(AUTH_REQUIRED_EVENT, onRequired);
    return () => window.removeEventListener(AUTH_REQUIRED_EVENT, onRequired);
  }, [refresh]);

  if (state === "loading") {
    return (
      <div className="flex min-h-screen items-center justify-center bg-background">
        <Loader2 className="h-6 w-6 animate-spin text-primary" />
      </div>
    );
  }
  if (state === "offline" || state.authenticated) return <>{children}</>;
  return (
    <LoginForm
      me={state}
      onDone={async () => {
        await refresh();
        await syncWithPostgres(true);
      }}
    />
  );
}

function LoginForm({ me, onDone }: { me: Me; onDone: () => Promise<void> }) {
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const setup = me.needsSetup;
  const blocked = setup && !me.canSetup;

  async function submit(e: FormEvent) {
    e.preventDefault();
    setError(null);
    setBusy(true);
    try {
      const res = await fetch(setup ? "./api/auth/setup" : "./api/auth/login", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ username, password }),
      });
      if (!res.ok) {
        const body = (await res.json().catch(() => ({}))) as { error?: string };
        throw new Error(body.error ?? "No se pudo entrar.");
      }
      await onDone();
    } catch (err) {
      setError(err instanceof Error ? err.message : "No se pudo entrar.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <main className="app-glow flex min-h-screen items-center justify-center px-4">
      <div className="w-full max-w-sm">
        <div className="mb-6 flex flex-col items-center gap-2 text-center">
          <Clapperboard className="h-9 w-9 text-primary" />
          <h1 className="text-2xl font-semibold">My Series</h1>
          <p className="text-sm text-muted-foreground">
            {blocked
              ? "Falta crear la cuenta. Por seguridad, solo se puede hacer desde la red de casa, con la dirección local de la app."
              : setup
                ? "Crea tu cuenta. Será la única de esta app."
                : "Entra para ver tus series."}
          </p>
        </div>
        {!blocked && (
          <form onSubmit={submit} className="space-y-4 rounded-2xl border border-border bg-card p-6">
            <div className="space-y-1.5">
              <Label htmlFor="username">Usuario</Label>
              <Input
                id="username"
                autoComplete="username"
                autoCapitalize="none"
                value={username}
                onChange={(e) => setUsername(e.target.value)}
                required
              />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="password">Contraseña</Label>
              <Input
                id="password"
                type="password"
                autoComplete={setup ? "new-password" : "current-password"}
                minLength={setup ? 8 : undefined}
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                required
              />
            </div>
            {error && (
              <p role="alert" className="text-sm text-destructive">
                {error}
              </p>
            )}
            <Button type="submit" className="w-full rounded-full" disabled={busy}>
              {busy && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
              {setup ? "Crear cuenta" : "Entrar"}
            </Button>
          </form>
        )}
      </div>
    </main>
  );
}
