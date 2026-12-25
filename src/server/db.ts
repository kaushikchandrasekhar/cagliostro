import { DatabaseSync } from "node:sqlite";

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

export class Db {
  private db: DatabaseSync;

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
      CREATE TABLE IF NOT EXISTS repertoire (
        user_id INTEGER NOT NULL REFERENCES users(id),
        fen3 TEXT NOT NULL,
        fen4 TEXT NOT NULL,
        my_move TEXT NOT NULL,
        best_move TEXT,
        depth INTEGER,
        PRIMARY KEY (user_id, fen3)
      );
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

  getRepertoire(userId: number): [string, string, string | null, number | null][] {
    const rows = this.db
      .prepare("SELECT fen4, my_move, best_move, depth FROM repertoire WHERE user_id = ?")
      .all(userId) as { fen4: string; my_move: string; best_move: string | null; depth: number | null }[];
    return rows.map((r) => [r.fen4, r.my_move, r.best_move, r.depth]);
  }

  /**
   * Set the repertoire move for a position. Keyed by fen3 (first three FEN
   * fields) so en-passant variants collapse into one row; the stored fen4
   * keeps whichever key was first written unless this is a new position.
   */
  setMyMove(userId: number, fen4Key: string, myMove: string): void {
    const fen3Key = fen4Key.split(" ").slice(0, 3).join(" ");
    this.db
      .prepare(
        `INSERT INTO repertoire (user_id, fen3, fen4, my_move) VALUES (?, ?, ?, ?)
         ON CONFLICT(user_id, fen3) DO UPDATE SET my_move = excluded.my_move`,
      )
      .run(userId, fen3Key, fen4Key, myMove);
  }

  importRepertoire(
    userId: number,
    rows: [string, string, string | null, number | null][],
    replace: boolean,
  ): number {
    this.db.exec("BEGIN");
    try {
      if (replace) this.db.prepare("DELETE FROM repertoire WHERE user_id = ?").run(userId);
      const stmt = this.db.prepare(
        `INSERT INTO repertoire (user_id, fen3, fen4, my_move, best_move, depth)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(user_id, fen3) DO UPDATE SET
           fen4 = excluded.fen4, my_move = excluded.my_move,
           best_move = excluded.best_move, depth = excluded.depth`,
      );
      for (const [fen4Key, myMove, bestMove, depth] of rows) {
        const fen3Key = fen4Key.split(" ").slice(0, 3).join(" ");
        stmt.run(userId, fen3Key, fen4Key, myMove, bestMove, depth);
      }
      this.db.exec("COMMIT");
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
    const row = this.db
      .prepare("SELECT COUNT(*) AS n FROM repertoire WHERE user_id = ?")
      .get(userId) as { n: number };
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
