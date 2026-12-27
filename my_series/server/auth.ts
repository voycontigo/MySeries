import { createHash, randomBytes, scrypt, timingSafeEqual } from "crypto";
import type { NextFunction, Request, Response, Router } from "express";
import express from "express";
import { initDb } from "./db";

// Cuenta única: solo se puede registrar el primer usuario, y nunca a través
// del proxy público (ver canSetup).

const COOKIE = "myseries_session";
const SESSION_DAYS = 30;
const SESSION_MS = SESSION_DAYS * 24 * 60 * 60 * 1000;
const MIN_PASSWORD = 8;

// Dirección fija desde la que el Supervisor reenvía Ingress. Esas peticiones ya
// vienen autenticadas por Home Assistant.
const INGRESS_IP = "172.30.32.2";

let schemaReady: Promise<void> | undefined;

function ensureAuthSchema(): Promise<void> {
  if (!schemaReady) {
    schemaReady = (async () => {
      const p = await initDb();
      await p.query(`
        CREATE TABLE IF NOT EXISTS app_users (
          id            INTEGER PRIMARY KEY DEFAULT 1 CHECK (id = 1),
          username      TEXT NOT NULL,
          password_hash TEXT NOT NULL,
          created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW()
        );
        CREATE TABLE IF NOT EXISTS app_sessions (
          token_hash TEXT PRIMARY KEY,
          expires_at TIMESTAMPTZ NOT NULL
        );
      `);
    })().catch((err) => {
      schemaReady = undefined;
      throw err;
    });
  }
  return schemaReady;
}

function derive(password: string, salt: Buffer): Promise<Buffer> {
  return new Promise((resolve, reject) =>
    scrypt(password, salt, 64, (err, key) => (err ? reject(err) : resolve(key))),
  );
}

async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16);
  return `scrypt$${salt.toString("hex")}$${(await derive(password, salt)).toString("hex")}`;
}

async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const [scheme, salt, hash] = stored.split("$");
  if (scheme !== "scrypt" || !salt || !hash) return false;
  const expected = Buffer.from(hash, "hex");
  const actual = await derive(password, Buffer.from(salt, "hex"));
  return expected.length === actual.length && timingSafeEqual(expected, actual);
}

const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");

function remoteIp(req: Request): string {
  return (req.socket.remoteAddress ?? "").replace(/^::ffff:/, "");
}

function isIngress(req: Request): boolean {
  return remoteIp(req) === INGRESS_IP;
}

/** El proxy inverso siempre añade X-Forwarded-For; en casa se entra sin él. */
function canSetup(req: Request): boolean {
  return isIngress(req) || req.headers["x-forwarded-for"] === undefined;
}

function clientKey(req: Request): string {
  // La última entrada es la que añade nuestro proxy; las anteriores las puede
  // falsificar el cliente.
  const xff = String(req.headers["x-forwarded-for"] ?? "").split(",").pop()?.trim();
  return xff || remoteIp(req);
}

// --- Límite de intentos ---
const WINDOW_MS = 15 * 60 * 1000;
const MAX_FAILS = 10;
const fails = new Map<string, { count: number; resetAt: number }>();

function isLimited(key: string): boolean {
  const f = fails.get(key);
  if (f && f.resetAt <= Date.now()) fails.delete(key);
  return (fails.get(key)?.count ?? 0) >= MAX_FAILS;
}

function recordAttempt(key: string) {
  const now = Date.now();
  for (const [k, v] of fails) if (v.resetAt <= now) fails.delete(k);
  const f = fails.get(key) ?? { count: 0, resetAt: now + WINDOW_MS };
  f.count++;
  fails.set(key, f);
}

// --- Sesiones ---
function readToken(req: Request): string | null {
  for (const part of (req.headers.cookie ?? "").split(";")) {
    const [name, value] = part.trim().split("=");
    if (name === COOKIE && value) return value;
  }
  return null;
}

function cookieOptions(req: Request) {
  return {
    httpOnly: true,
    sameSite: "lax" as const,
    path: "/",
    // Secure por https; por http en la red local el navegador la descartaría.
    secure: req.headers["x-forwarded-proto"] === "https",
  };
}

async function startSession(req: Request, res: Response) {
  const p = await initDb();
  const token = randomBytes(32).toString("base64url");
  await p.query("DELETE FROM app_sessions WHERE expires_at <= NOW()");
  await p.query("INSERT INTO app_sessions (token_hash, expires_at) VALUES ($1, $2)", [
    sha256(token),
    new Date(Date.now() + SESSION_MS),
  ]);
  res.cookie(COOKIE, token, { ...cookieOptions(req), maxAge: SESSION_MS });
}

async function isAuthenticated(req: Request): Promise<boolean> {
  if (isIngress(req)) return true;
  const token = readToken(req);
  if (!token) return false;
  await ensureAuthSchema();
  const p = await initDb();
  const r = await p.query(
    "SELECT 1 FROM app_sessions WHERE token_hash = $1 AND expires_at > NOW()",
    [sha256(token)],
  );
  return r.rows.length > 0;
}

function fail(res: Response, err: unknown) {
  console.error("[Auth]", err);
  res.status(503).json({ error: "No se pudo comprobar la sesión. Inténtalo de nuevo." });
}

export async function requireAuth(req: Request, res: Response, next: NextFunction) {
  try {
    if (await isAuthenticated(req)) return next();
    res.status(401).json({ error: "Inicia sesión para continuar." });
  } catch (err) {
    fail(res, err);
  }
}

function readCredentials(req: Request): { username: string; password: string } | null {
  const { username, password } = (req.body ?? {}) as Record<string, unknown>;
  if (typeof username !== "string" || typeof password !== "string") return null;
  const name = username.trim();
  if (!name || name.length > 60 || !password || password.length > 200) return null;
  return { username: name, password };
}

export function authRouter(): Router {
  const router = express.Router();

  router.get("/me", async (req, res) => {
    try {
      await ensureAuthSchema();
      const p = await initDb();
      const users = await p.query("SELECT 1 FROM app_users");
      res.json({
        authenticated: await isAuthenticated(req),
        needsSetup: users.rows.length === 0,
        canSetup: canSetup(req),
        ingress: isIngress(req),
      });
    } catch (err) {
      fail(res, err);
    }
  });

  router.post("/setup", async (req, res) => {
    try {
      if (!canSetup(req)) {
        res.status(403).json({ error: "La cuenta solo se puede crear desde la red de casa." });
        return;
      }
      const c = readCredentials(req);
      if (!c || c.password.length < MIN_PASSWORD) {
        res.status(400).json({
          error: `Indica un usuario y una contraseña de al menos ${MIN_PASSWORD} caracteres.`,
        });
        return;
      }
      await ensureAuthSchema();
      const p = await initDb();
      const r = await p.query(
        `INSERT INTO app_users (id, username, password_hash) VALUES (1, $1, $2)
         ON CONFLICT (id) DO NOTHING RETURNING id`,
        [c.username, await hashPassword(c.password)],
      );
      if (r.rows.length === 0) {
        res.status(409).json({ error: "El registro está cerrado. Inicia sesión." });
        return;
      }
      await startSession(req, res);
      res.json({ ok: true });
    } catch (err) {
      fail(res, err);
    }
  });

  router.post("/login", async (req, res) => {
    try {
      const key = clientKey(req);
      if (isLimited(key)) {
        res.status(429).json({ error: "Demasiados intentos. Espera 15 minutos." });
        return;
      }
      // Se cuenta antes de comprobar para que las ráfagas en paralelo no se
      // salten el límite; un acceso correcto lo pone a cero.
      recordAttempt(key);
      const c = readCredentials(req);
      await ensureAuthSchema();
      const p = await initDb();
      const row = (await p.query("SELECT username, password_hash FROM app_users")).rows[0];
      const ok =
        c !== null &&
        row !== undefined &&
        (await verifyPassword(c.password, row.password_hash)) &&
        row.username.toLowerCase() === c.username.toLowerCase();
      if (!ok) {
        res.status(401).json({ error: "Usuario o contraseña incorrectos." });
        return;
      }
      fails.delete(key);
      await startSession(req, res);
      res.json({ ok: true });
    } catch (err) {
      fail(res, err);
    }
  });

  router.post("/logout", async (req, res) => {
    try {
      const token = readToken(req);
      if (token) {
        await ensureAuthSchema();
        const p = await initDb();
        await p.query("DELETE FROM app_sessions WHERE token_hash = $1", [sha256(token)]);
      }
      res.clearCookie(COOKIE, cookieOptions(req));
      res.json({ ok: true });
    } catch (err) {
      fail(res, err);
    }
  });

  return router;
}
