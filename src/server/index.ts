import Fastify from "fastify";
import cookie from "@fastify/cookie";
import fastifyStatic from "@fastify/static";
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Db } from "./db.js";
import { codeChallengeS256, generateCodeVerifier, generateState } from "../shared/pkce.js";
import { fen3, fen4 } from "../shared/repertoire.js";

// Load .env for local runs (cp .env.example .env). Real environment
// variables (Fly secrets, Docker -e) take precedence and no .env file
// exists there, so a missing file is fine.
try {
  process.loadEnvFile();
} catch {
  // no .env file — rely on the actual environment / defaults below
}

const PORT = Number(process.env.PORT ?? 3000);
const BASE_URL = (process.env.BASE_URL ?? `http://localhost:${PORT}`).replace(/\/$/, "");
const SESSION_SECRET = process.env.SESSION_SECRET ?? "dev-secret-change-me";
const DATABASE_PATH = process.env.DATABASE_PATH ?? "./cagliostro.db";
const CLIENT_ID = "cagliostro";
const EXPLORER_CACHE_MS = 6 * 60 * 60 * 1000; // 6h; explorer data changes slowly

const db = new Db(DATABASE_PATH);
const app = Fastify({ logger: true });

await app.register(cookie, { secret: SESSION_SECRET });

const here = path.dirname(fileURLToPath(import.meta.url));
const clientDir = path.resolve(here, "../../dist-client");
if (existsSync(clientDir)) {
  await app.register(fastifyStatic, { root: clientDir, wildcard: false });
}

function sessionFromRequest(req: { cookies: Record<string, string | undefined> }) {
  const raw = req.cookies.session;
  if (!raw) return undefined;
  const unsigned = app.unsignCookie(raw);
  if (!unsigned.valid || !unsigned.value) return undefined;
  return db.getSession(unsigned.value);
}

// --- Auth: Lichess OAuth 2.0 with PKCE (public client, no secret) ---

app.get("/auth/login", async (_req, reply) => {
  const verifier = generateCodeVerifier((n) => randomBytes(n));
  const state = generateState((n) => randomBytes(n));
  db.saveOauthPending(state, verifier);
  const params = new URLSearchParams({
    response_type: "code",
    client_id: CLIENT_ID,
    redirect_uri: `${BASE_URL}/auth/callback`,
    code_challenge_method: "S256",
    code_challenge: await codeChallengeS256(verifier),
    state,
  });
  return reply.redirect(`https://lichess.org/oauth?${params}`);
});

app.get("/auth/callback", async (req, reply) => {
  const { code, state, error } = req.query as { code?: string; state?: string; error?: string };
  if (error || !code || !state) return reply.redirect("/?login=failed");
  const verifier = db.takeOauthPending(state);
  if (!verifier) return reply.redirect("/?login=failed");

  const tokenRes = await fetch("https://lichess.org/api/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code,
      code_verifier: verifier,
      redirect_uri: `${BASE_URL}/auth/callback`,
      client_id: CLIENT_ID,
    }),
  });
  if (!tokenRes.ok) {
    app.log.warn({ status: tokenRes.status }, "lichess token exchange failed");
    return reply.redirect("/?login=failed");
  }
  const { access_token: token } = (await tokenRes.json()) as { access_token: string };

  const accountRes = await fetch("https://lichess.org/api/account", {
    headers: { Authorization: `Bearer ${token}` },
  });
  if (!accountRes.ok) return reply.redirect("/?login=failed");
  const account = (await accountRes.json()) as { id: string; username: string };

  const user = db.upsertUser(account.id, account.username);
  const sessionId = randomBytes(32).toString("hex");
  // The Lichess token lives only in this server-side session row; it is
  // never sent to the browser.
  db.createSession(sessionId, user.id, token);
  reply.setCookie("session", sessionId, {
    path: "/",
    httpOnly: true,
    signed: true,
    sameSite: "lax",
    secure: BASE_URL.startsWith("https://"),
    maxAge: 60 * 60 * 24 * 90,
  });
  return reply.redirect("/");
});

app.post("/auth/logout", async (req, reply) => {
  const session = sessionFromRequest(req);
  if (session) {
    // Best-effort revoke so the token stops working everywhere.
    fetch("https://lichess.org/api/token", {
      method: "DELETE",
      headers: { Authorization: `Bearer ${session.lichessToken}` },
    }).catch(() => undefined);
    db.deleteSession(session.id);
  }
  reply.clearCookie("session", { path: "/" });
  return { ok: true };
});

app.get("/api/me", async (req, reply) => {
  const session = sessionFromRequest(req);
  if (!session) return reply.code(401).send({ error: "not_logged_in" });
  return { username: session.user.username };
});

// --- Repertoires (multiple independent repertoires per user) ---

function parseColor(value: unknown): "white" | "black" | null | undefined {
  if (value === undefined || value === null) return null;
  if (value === "white" || value === "black") return value;
  return undefined; // invalid
}

function parseName(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const name = value.trim();
  return name.length >= 1 && name.length <= 80 ? name : undefined;
}

app.get("/api/repertoires", async (req, reply) => {
  const session = sessionFromRequest(req);
  if (!session) return reply.code(401).send({ error: "not_logged_in" });
  db.ensureDefaultRepertoire(session.userId);
  return { repertoires: db.listRepertoires(session.userId) };
});

app.post("/api/repertoires", async (req, reply) => {
  const session = sessionFromRequest(req);
  if (!session) return reply.code(401).send({ error: "not_logged_in" });
  const body = (req.body ?? {}) as { name?: unknown; color?: unknown };
  const name = parseName(body.name);
  const color = parseColor(body.color);
  if (!name || color === undefined) return reply.code(400).send({ error: "bad_request" });
  return reply.code(201).send({ repertoire: db.createRepertoire(session.userId, name, color) });
});

app.patch("/api/repertoires/:id", async (req, reply) => {
  const session = sessionFromRequest(req);
  if (!session) return reply.code(401).send({ error: "not_logged_in" });
  const id = Number((req.params as { id: string }).id);
  const body = (req.body ?? {}) as { name?: unknown; color?: unknown };
  const name = parseName(body.name);
  const color = parseColor(body.color);
  if (!Number.isInteger(id) || !name || color === undefined) {
    return reply.code(400).send({ error: "bad_request" });
  }
  const repertoire = db.renameRepertoire(session.userId, id, name, color);
  if (!repertoire) return reply.code(404).send({ error: "not_found" });
  return { repertoire };
});

app.delete("/api/repertoires/:id", async (req, reply) => {
  const session = sessionFromRequest(req);
  if (!session) return reply.code(401).send({ error: "not_logged_in" });
  const id = Number((req.params as { id: string }).id);
  if (!Number.isInteger(id)) return reply.code(400).send({ error: "bad_request" });
  const result = db.deleteRepertoire(session.userId, id);
  if (result === "not_found") return reply.code(404).send({ error: "not_found" });
  if (result === "last") return reply.code(409).send({ error: "last_repertoire" });
  return { ok: true };
});

app.get("/api/repertoires/:id/positions", async (req, reply) => {
  const session = sessionFromRequest(req);
  if (!session) return reply.code(401).send({ error: "not_logged_in" });
  const id = Number((req.params as { id: string }).id);
  const rows = Number.isInteger(id) ? db.getRepertoire(session.userId, id) : undefined;
  if (!rows) return reply.code(404).send({ error: "not_found" });
  return { rows };
});

app.post("/api/repertoires/:id/move", async (req, reply) => {
  const session = sessionFromRequest(req);
  if (!session) return reply.code(401).send({ error: "not_logged_in" });
  const id = Number((req.params as { id: string }).id);
  const { fen, myMove } = (req.body ?? {}) as { fen?: string; myMove?: string };
  if (!fen || !myMove || !/^[a-h][1-8][a-h][1-8][qrbn]?$/.test(myMove)) {
    return reply.code(400).send({ error: "bad_request" });
  }
  if (!Number.isInteger(id) || !db.setMyMove(session.userId, id, fen4(fen), myMove)) {
    return reply.code(404).send({ error: "not_found" });
  }
  return { ok: true };
});

app.post(
  "/api/repertoires/:id/import",
  { bodyLimit: 64 * 1024 * 1024 },
  async (req, reply) => {
    const session = sessionFromRequest(req);
    if (!session) return reply.code(401).send({ error: "not_logged_in" });
    const id = Number((req.params as { id: string }).id);
    const { rows, replace } = (req.body ?? {}) as {
      rows?: [string, string, string | null, number | null][];
      replace?: boolean;
    };
    if (!Array.isArray(rows)) return reply.code(400).send({ error: "bad_request" });
    const count = Number.isInteger(id)
      ? db.importRepertoire(session.userId, id, rows, replace === true)
      : undefined;
    if (count === undefined) return reply.code(404).send({ error: "not_found" });
    return { ok: true, count };
  },
);

// Legacy single-repertoire endpoints, mapped to the default repertoire.
app.get("/api/repertoire", async (req, reply) => {
  const session = sessionFromRequest(req);
  if (!session) return reply.code(401).send({ error: "not_logged_in" });
  const repertoire = db.ensureDefaultRepertoire(session.userId);
  return { rows: db.getRepertoire(session.userId, repertoire.id) ?? [] };
});

app.post("/api/repertoire/move", async (req, reply) => {
  const session = sessionFromRequest(req);
  if (!session) return reply.code(401).send({ error: "not_logged_in" });
  const { fen, myMove } = (req.body ?? {}) as { fen?: string; myMove?: string };
  if (!fen || !myMove || !/^[a-h][1-8][a-h][1-8][qrbn]?$/.test(myMove)) {
    return reply.code(400).send({ error: "bad_request" });
  }
  const repertoire = db.ensureDefaultRepertoire(session.userId);
  db.setMyMove(session.userId, repertoire.id, fen4(fen), myMove);
  return { ok: true };
});

app.post(
  "/api/repertoire/import",
  { bodyLimit: 64 * 1024 * 1024 },
  async (req, reply) => {
    const session = sessionFromRequest(req);
    if (!session) return reply.code(401).send({ error: "not_logged_in" });
    const { rows, replace } = (req.body ?? {}) as {
      rows?: [string, string, string | null, number | null][];
      replace?: boolean;
    };
    if (!Array.isArray(rows)) return reply.code(400).send({ error: "bad_request" });
    const repertoire = db.ensureDefaultRepertoire(session.userId);
    const count = db.importRepertoire(session.userId, repertoire.id, rows, replace === true);
    return { ok: true, count };
  },
);

// --- Lichess explorer proxy (cached; token attached server-side) ---
// The /lichess endpoint requires a token; /masters is open. Rate limit is
// roughly 20 requests/minute per token, hence the server-side cache.

app.get("/api/explorer", async (req, reply) => {
  const q = req.query as { db?: string; fen?: string; ratings?: string; speeds?: string };
  if (!q.fen || (q.db !== "lichess" && q.db !== "masters")) {
    return reply.code(400).send({ error: "bad_request" });
  }
  const session = sessionFromRequest(req);
  if (q.db === "lichess" && !session) {
    return reply.code(401).send({ error: "login_required" });
  }
  const params = new URLSearchParams({ fen: q.fen, topGames: "0", recentGames: "0" });
  if (q.db === "lichess") {
    params.set("speeds", q.speeds ?? "blitz,rapid,classical");
    if (q.ratings) params.set("ratings", q.ratings);
  }
  const cacheKey = `${q.db}?${params.toString()}`;
  const cached = db.getExplorerCache(cacheKey, EXPLORER_CACHE_MS);
  if (cached) return reply.type("application/json").send(cached);

  const res = await fetch(`https://explorer.lichess.org/${q.db}?${params}`, {
    headers: session ? { Authorization: `Bearer ${session.lichessToken}` } : {},
  });
  if (!res.ok) {
    return reply.code(res.status === 429 ? 429 : 502).send({ error: "explorer_unavailable" });
  }
  const body = await res.text();
  db.putExplorerCache(cacheKey, body);
  return reply.type("application/json").send(body);
});

// --- Evaluation cache + Lichess cloud eval proxy ---

type EvalLine = { cp: number | null; mate: number | null; pv: string[] };

app.get("/api/eval", async (req, reply) => {
  const { fen } = req.query as { fen?: string };
  if (!fen) return reply.code(400).send({ error: "bad_request" });
  const hit = db.getEval(fen3(fen));
  if (!hit) return reply.code(404).send({ error: "no_cached_eval" });
  return hit;
});

app.post("/api/eval", async (req, reply) => {
  const session = sessionFromRequest(req);
  if (!session) return reply.code(401).send({ error: "not_logged_in" });
  const { fen, depth, lines } = req.body as { fen?: string; depth?: number; lines?: EvalLine[] };
  if (!fen || typeof depth !== "number" || !Array.isArray(lines)) {
    return reply.code(400).send({ error: "bad_request" });
  }
  db.putEval(fen4(fen), depth, lines, "local");
  return { ok: true };
});

app.get("/api/cloud-eval", async (req, reply) => {
  const { fen, multiPv } = req.query as { fen?: string; multiPv?: string };
  if (!fen) return reply.code(400).send({ error: "bad_request" });
  const session = sessionFromRequest(req);
  const params = new URLSearchParams({ fen, multiPv: multiPv ?? "3" });
  const res = await fetch(`https://lichess.org/api/cloud-eval?${params}`, {
    headers: session ? { Authorization: `Bearer ${session.lichessToken}` } : {},
  });
  if (res.status === 404) return reply.code(404).send({ error: "no_cloud_eval" });
  if (!res.ok) return reply.code(res.status === 429 ? 429 : 502).send({ error: "cloud_eval_unavailable" });
  const data = (await res.json()) as {
    depth: number;
    pvs: { cp?: number; mate?: number; moves: string }[];
  };
  const lines: EvalLine[] = data.pvs.map((pv) => ({
    cp: pv.cp ?? null,
    mate: pv.mate ?? null,
    pv: pv.moves.split(" "),
  }));
  db.putEval(fen4(fen), data.depth, lines, "lichess-cloud");
  return { depth: data.depth, lines, source: "lichess-cloud" };
});

app.get("/healthz", async () => ({ ok: true }));

// SPA fallback for client-side routes.
app.setNotFoundHandler(async (req, reply) => {
  if (req.url.startsWith("/api/") || req.url.startsWith("/auth/")) {
    return reply.code(404).send({ error: "not_found" });
  }
  if (existsSync(path.join(clientDir, "index.html"))) {
    return reply.sendFile("index.html");
  }
  return reply.code(404).send({ error: "client_not_built" });
});

await app.listen({ port: PORT, host: "0.0.0.0" });
