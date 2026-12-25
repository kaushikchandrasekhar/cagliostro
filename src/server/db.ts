import { createRequire } from "node:module";

// Loaded via createRequire: Vite/Vitest (used for tests) cannot resolve
// the node:sqlite builtin, while plain Node and tsc output handle it fine.
const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite") as typeof import("node:sqlite");

export type User = {
  id: number;
  lichessId: string;
  username: string;
};

export type Session = {
  id: string;
  userId: number;
  lichessToken: string;
  createdAt: number;
};

export type Repertoire = {
  id: number;
  userId: number;
  name: string;
  color: "white" | "black" | null;
  createdAt: number;
  positionCount: number;
};

export class Db {
  private db: InstanceType<typeof DatabaseSync>;

  constructor(path: string) {
    this.db = new DatabaseSync(path);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS users (
        id INTEGER PRIMARY KEY,
        lichess_id TEXT NOT NULL UNIQUE,
        username TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS sessions (
        id TEXT PRIMARY KEY,
        user_id INTEGER NOT NULL REFERENCES users(id),
        lichess_token TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS repertoires (
        id INTEGER PRIMARY KEY,
        user_id INTEGER NOT NULL REFERENCES users(id),
        name TEXT NOT NULL,
        color TEXT CHECK (color IN ('white', 'black')),
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS repertoires_user ON repertoires(user_id);
      CREATE TABLE IF NOT EXISTS explorer_cache (
        cache_key TEXT PRIMARY KEY,
        body TEXT NOT NULL,
        fetched_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS eval_cache (
        fen3 TEXT PRIMARY KEY,
        fen4 TEXT NOT NULL,
        depth INTEGER NOT NULL,
        score_cp INTEGER,
        mate INTEGER,
        lines TEXT NOT NULL,
        source TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS oauth_pending (
        state TEXT PRIMARY KEY,
        verifier TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
    `);
    this.migratePositions();
  }

  /**
   * Positions live in `positions`, scoped by repertoire_id. Older databases
   * have a single per-user `repertoire` table; move each user's rows into a
   * default repertoire ("My repertoire") created for them. Idempotent:
   * once `positions` exists and `repertoire` is gone, this is a no-op.
   */
  private migratePositions(): void {
    const tables = (
      this.db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
        .all() as { name: string }[]
    ).map((r) => r.name);

    if (!tables.includes("positions")) {
      this.db.exec(`
        CREATE TABLE positions (
          repertoire_id INTEGER NOT NULL REFERENCES repertoires(id),
          fen3 TEXT NOT NULL,
          fen4 TEXT NOT NULL,
          my_move TEXT NOT NULL,
          best_move TEXT,
          depth INTEGER,
          PRIMARY KEY (repertoire_id, fen3)
        );
      `);
    }

    if (tables.includes("repertoire")) {
      this.db.exec("BEGIN");
      try {
        const userIds = this.db
          .prepare("SELECT DISTINCT user_id FROM repertoire")
          .all() as { user_id: number }[];
        const insertRepertoire = this.db.prepare(
          "INSERT INTO repertoires (user_id, name, color, created_at) VALUES (?, 'My repertoire', NULL, ?)",
        );
        const copy = this.db.prepare(
          `INSERT INTO positions (repertoire_id, fen3, fen4, my_move, best_move, depth)
           SELECT ?, fen3, fen4, my_move, best_move, depth FROM repertoire WHERE user_id = ?
           ON CONFLICT(repertoire_id, fen3) DO NOTHING`,
        );
        for (const { user_id } of userIds) {
          const info = insertRepertoire.run(user_id, Date.now());
          copy.run(Number(info.lastInsertRowid), user_id);
        }
        this.db.exec("DROP TABLE repertoire");
        this.db.exec("COMMIT");
      } catch (err) {
        this.db.exec("ROLLBACK");
        throw err;
      }
    }
  }

  upsertUser(lichessId: string, username: string): User {
    this.db
      .prepare(
        `INSERT INTO users (lichess_id, username, created_at) VALUES (?, ?, ?)
         ON CONFLICT(lichess_id) DO UPDATE SET username = excluded.username`,
      )
      .run(lichessId, username, Date.now());
    const row = this.db
      .prepare("SELECT id, lichess_id, username FROM users WHERE lichess_id = ?")
      .get(lichessId) as { id: number; lichess_id: string; username: string };
    return { id: row.id, lichessId: row.lichess_id, username: row.username };
  }

  createSession(id: string, userId: number, lichessToken: string): void {
    this.db
      .prepare("INSERT INTO sessions (id, user_id, lichess_token, created_at) VALUES (?, ?, ?, ?)")
      .run(id, userId, lichessToken, Date.now());
  }

  getSession(id: string): (Session & { user: User }) | undefined {
    const row = this.db
      .prepare(
        `SELECT s.id, s.user_id, s.lichess_token, s.created_at,
                u.lichess_id, u.username
         FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.id = ?`,
      )
      .get(id) as
      | {
          id: string;
          user_id: number;
          lichess_token: string;
          created_at: number;
          lichess_id: string;
          username: string;
        }
      | undefined;
    if (!row) return undefined;
    return {
      id: row.id,
      userId: row.user_id,
      lichessToken: row.lichess_token,
      createdAt: row.created_at,
      user: { id: row.user_id, lichessId: row.lichess_id, username: row.username },
    };
  }

  deleteSession(id: string): void {
    this.db.prepare("DELETE FROM sessions WHERE id = ?").run(id);
  }

  saveOauthPending(state: string, verifier: string): void {
    // Opportunistic cleanup of stale login attempts (>10 minutes).
    this.db.prepare("DELETE FROM oauth_pending WHERE created_at < ?").run(Date.now() - 600_000);
    this.db
      .prepare("INSERT INTO oauth_pending (state, verifier, created_at) VALUES (?, ?, ?)")
      .run(state, verifier, Date.now());
  }

  takeOauthPending(state: string): string | undefined {
    const row = this.db
      .prepare("SELECT verifier FROM oauth_pending WHERE state = ?")
      .get(state) as { verifier: string } | undefined;
    if (row) this.db.prepare("DELETE FROM oauth_pending WHERE state = ?").run(state);
    return row?.verifier;
  }

  // --- Repertoires (multiple independent repertoires per user) ---

  private toRepertoire(row: {
    id: number;
    user_id: number;
    name: string;
    color: "white" | "black" | null;
    created_at: number;
    position_count: number;
  }): Repertoire {
    return {
      id: row.id,
      userId: row.user_id,
      name: row.name,
      color: row.color,
      createdAt: row.created_at,
      positionCount: row.position_count,
    };
  }

  listRepertoires(userId: number): Repertoire[] {
    const rows = this.db
      .prepare(
        `SELECT r.id, r.user_id, r.name, r.color, r.created_at,
                (SELECT COUNT(*) FROM positions p WHERE p.repertoire_id = r.id) AS position_count
         FROM repertoires r WHERE r.user_id = ? ORDER BY r.created_at, r.id`,
      )
      .all(userId) as Parameters<Db["toRepertoire"]>[0][];
    return rows.map((r) => this.toRepertoire(r));
  }

  /** The user's first repertoire, creating the default one if they have none. */
  ensureDefaultRepertoire(userId: number): Repertoire {
    const existing = this.listRepertoires(userId);
    if (existing.length > 0) return existing[0];
    return this.createRepertoire(userId, "My repertoire", null);
  }

  createRepertoire(
    userId: number,
    name: string,
    color: "white" | "black" | null,
  ): Repertoire {
    const info = this.db
      .prepare("INSERT INTO repertoires (user_id, name, color, created_at) VALUES (?, ?, ?, ?)")
      .run(userId, name, color, Date.now());
    return this.getRepertoireMeta(userId, Number(info.lastInsertRowid))!;
  }

  getRepertoireMeta(userId: number, repertoireId: number): Repertoire | undefined {
    const row = this.db
      .prepare(
        `SELECT r.id, r.user_id, r.name, r.color, r.created_at,
                (SELECT COUNT(*) FROM positions p WHERE p.repertoire_id = r.id) AS position_count
         FROM repertoires r WHERE r.user_id = ? AND r.id = ?`,
      )
      .get(userId, repertoireId) as Parameters<Db["toRepertoire"]>[0] | undefined;
    return row ? this.toRepertoire(row) : undefined;
  }

  renameRepertoire(
    userId: number,
    repertoireId: number,
    name: string,
    color: "white" | "black" | null,
  ): Repertoire | undefined {
    const info = this.db
      .prepare("UPDATE repertoires SET name = ?, color = ? WHERE user_id = ? AND id = ?")
      .run(name, color, userId, repertoireId);
    if (info.changes === 0) return undefined;
    return this.getRepertoireMeta(userId, repertoireId);
  }

  /**
   * Delete a repertoire and its positions. Returns "deleted", "not_found"
   * (missing or not owned), or "last" when it is the user's only repertoire.
   */
  deleteRepertoire(userId: number, repertoireId: number): "deleted" | "not_found" | "last" {
    if (!this.getRepertoireMeta(userId, repertoireId)) return "not_found";
    if (this.listRepertoires(userId).length <= 1) return "last";
    this.db.exec("BEGIN");
    try {
      this.db.prepare("DELETE FROM positions WHERE repertoire_id = ?").run(repertoireId);
      this.db
        .prepare("DELETE FROM repertoires WHERE user_id = ? AND id = ?")
        .run(userId, repertoireId);
      this.db.exec("COMMIT");
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
    return "deleted";
  }

  /** Positions of one repertoire, or undefined if not owned by the user. */
  getRepertoire(
    userId: number,
    repertoireId: number,
  ): [string, string, string | null, number | null][] | undefined {
    if (!this.getRepertoireMeta(userId, repertoireId)) return undefined;
    const rows = this.db
      .prepare("SELECT fen4, my_move, best_move, depth FROM positions WHERE repertoire_id = ?")
      .all(repertoireId) as {
      fen4: string;
      my_move: string;
      best_move: string | null;
      depth: number | null;
    }[];
    return rows.map((r) => [r.fen4, r.my_move, r.best_move, r.depth]);
  }

  /**
   * Set the repertoire move for a position. Keyed by fen3 (first three FEN
   * fields) so en-passant variants collapse into one row; the stored fen4
   * keeps whichever key was first written unless this is a new position.
   * Returns false when the repertoire is not owned by the user.
   */
  setMyMove(userId: number, repertoireId: number, fen4Key: string, myMove: string): boolean {
    if (!this.getRepertoireMeta(userId, repertoireId)) return false;
    const fen3Key = fen4Key.split(" ").slice(0, 3).join(" ");
    this.db
      .prepare(
        `INSERT INTO positions (repertoire_id, fen3, fen4, my_move) VALUES (?, ?, ?, ?)
         ON CONFLICT(repertoire_id, fen3) DO UPDATE SET my_move = excluded.my_move`,
      )
      .run(repertoireId, fen3Key, fen4Key, myMove);
    return true;
  }

  /** Import into one repertoire; returns its new size, or undefined if not owned. */
  importRepertoire(
    userId: number,
    repertoireId: number,
    rows: [string, string, string | null, number | null][],
    replace: boolean,
  ): number | undefined {
    if (!this.getRepertoireMeta(userId, repertoireId)) return undefined;
    this.db.exec("BEGIN");
    try {
      if (replace) {
        this.db.prepare("DELETE FROM positions WHERE repertoire_id = ?").run(repertoireId);
      }
      const stmt = this.db.prepare(
        `INSERT INTO positions (repertoire_id, fen3, fen4, my_move, best_move, depth)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(repertoire_id, fen3) DO UPDATE SET
           fen4 = excluded.fen4, my_move = excluded.my_move,
           best_move = excluded.best_move, depth = excluded.depth`,
      );
      for (const [fen4Key, myMove, bestMove, depth] of rows) {
        const fen3Key = fen4Key.split(" ").slice(0, 3).join(" ");
        stmt.run(repertoireId, fen3Key, fen4Key, myMove, bestMove, depth);
      }
      this.db.exec("COMMIT");
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
    const row = this.db
      .prepare("SELECT COUNT(*) AS n FROM positions WHERE repertoire_id = ?")
      .get(repertoireId) as { n: number };
    return row.n;
  }

  getExplorerCache(key: string, maxAgeMs: number): string | undefined {
    const row = this.db
      .prepare("SELECT body, fetched_at FROM explorer_cache WHERE cache_key = ?")
      .get(key) as { body: string; fetched_at: number } | undefined;
    if (!row || Date.now() - row.fetched_at > maxAgeMs) return undefined;
    return row.body;
  }

  putExplorerCache(key: string, body: string): void {
    this.db
      .prepare(
        `INSERT INTO explorer_cache (cache_key, body, fetched_at) VALUES (?, ?, ?)
         ON CONFLICT(cache_key) DO UPDATE SET body = excluded.body, fetched_at = excluded.fetched_at`,
      )
      .run(key, body, Date.now());
  }

  getEval(fen3Key: string): { depth: number; lines: unknown; source: string } | undefined {
    const row = this.db
      .prepare("SELECT depth, lines, source FROM eval_cache WHERE fen3 = ?")
      .get(fen3Key) as { depth: number; lines: string; source: string } | undefined;
    if (!row) return undefined;
    return { depth: row.depth, lines: JSON.parse(row.lines), source: row.source };
  }

  /** Store an evaluation only if deeper than what is already cached. */
  putEval(fen4Key: string, depth: number, lines: unknown, source: string): void {
    const fen3Key = fen4Key.split(" ").slice(0, 3).join(" ");
    this.db
      .prepare(
        `INSERT INTO eval_cache (fen3, fen4, depth, lines, source, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(fen3) DO UPDATE SET
           fen4 = excluded.fen4, depth = excluded.depth, lines = excluded.lines,
           source = excluded.source, updated_at = excluded.updated_at
         WHERE excluded.depth > eval_cache.depth`,
      )
      .run(fen3Key, fen4Key, depth, JSON.stringify(lines), source, Date.now());
  }
}
