import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createRequire } from "node:module";

const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite") as typeof import("node:sqlite");
import { afterEach, describe, expect, it } from "vitest";
import { Db } from "../src/server/db.js";

const START = "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq -";
const AFTER_E4 = "rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq -";

describe("multiple repertoires", () => {
  it("creates a default repertoire on demand and lists it", () => {
    const db = new Db(":memory:");
    const user = db.upsertUser("alice", "Alice");
    expect(db.listRepertoires(user.id)).toEqual([]);
    const def = db.ensureDefaultRepertoire(user.id);
    expect(def.name).toBe("My repertoire");
    expect(def.color).toBeNull();
    expect(def.positionCount).toBe(0);
    // Idempotent: asking again returns the same repertoire.
    expect(db.ensureDefaultRepertoire(user.id).id).toBe(def.id);
    expect(db.listRepertoires(user.id)).toHaveLength(1);
  });

  it("keeps positions independent between repertoires", () => {
    const db = new Db(":memory:");
    const user = db.upsertUser("alice", "Alice");
    const white = db.createRepertoire(user.id, "White", "white");
    const black = db.createRepertoire(user.id, "Black", "black");
    expect(db.setMyMove(user.id, white.id, START, "c2c4")).toBe(true);
    expect(db.setMyMove(user.id, black.id, AFTER_E4, "c7c5")).toBe(true);
    expect(db.getRepertoire(user.id, white.id)).toEqual([[START, "c2c4", null, null]]);
    expect(db.getRepertoire(user.id, black.id)).toEqual([[AFTER_E4, "c7c5", null, null]]);
    const listed = db.listRepertoires(user.id);
    expect(listed.map((r) => [r.name, r.color, r.positionCount])).toEqual([
      ["White", "white", 1],
      ["Black", "black", 1],
    ]);
  });

  it("scopes import (replace and merge) to one repertoire", () => {
    const db = new Db(":memory:");
    const user = db.upsertUser("alice", "Alice");
    const a = db.createRepertoire(user.id, "A", null);
    const b = db.createRepertoire(user.id, "B", null);
    db.setMyMove(user.id, b.id, START, "e2e4");
    const count = db.importRepertoire(user.id, a.id, [[START, "d2d4", null, null]], true);
    expect(count).toBe(1);
    expect(db.getRepertoire(user.id, b.id)).toEqual([[START, "e2e4", null, null]]);
    // Replace in A does not touch B; merge adds.
    db.importRepertoire(user.id, a.id, [[AFTER_E4, "e7e5", null, null]], false);
    expect(db.getRepertoire(user.id, a.id)).toHaveLength(2);
    db.importRepertoire(user.id, a.id, [[AFTER_E4, "c7c5", null, null]], true);
    expect(db.getRepertoire(user.id, a.id)).toEqual([[AFTER_E4, "c7c5", null, null]]);
    expect(db.getRepertoire(user.id, b.id)).toHaveLength(1);
  });

  it("enforces ownership on every operation", () => {
    const db = new Db(":memory:");
    const alice = db.upsertUser("alice", "Alice");
    const bob = db.upsertUser("bob", "Bob");
    const mine = db.createRepertoire(alice.id, "Mine", null);
    db.setMyMove(alice.id, mine.id, START, "c2c4");

    expect(db.getRepertoire(bob.id, mine.id)).toBeUndefined();
    expect(db.setMyMove(bob.id, mine.id, START, "e2e4")).toBe(false);
    expect(db.importRepertoire(bob.id, mine.id, [], true)).toBeUndefined();
    expect(db.renameRepertoire(bob.id, mine.id, "Stolen", null)).toBeUndefined();
    expect(db.deleteRepertoire(bob.id, mine.id)).toBe("not_found");
    expect(db.listRepertoires(bob.id)).toEqual([]);
    // Alice's data untouched.
    expect(db.getRepertoire(alice.id, mine.id)).toEqual([[START, "c2c4", null, null]]);
  });

  it("renames and deletes, but never deletes the last repertoire", () => {
    const db = new Db(":memory:");
    const user = db.upsertUser("alice", "Alice");
    const a = db.createRepertoire(user.id, "A", null);
    expect(db.deleteRepertoire(user.id, a.id)).toBe("last");

    const b = db.createRepertoire(user.id, "B", null);
    db.setMyMove(user.id, b.id, START, "e2e4");
    const renamed = db.renameRepertoire(user.id, b.id, "Sicilian", "black");
    expect(renamed?.name).toBe("Sicilian");
    expect(renamed?.color).toBe("black");

    expect(db.deleteRepertoire(user.id, b.id)).toBe("deleted");
    expect(db.listRepertoires(user.id).map((r) => r.name)).toEqual(["A"]);
    expect(db.getRepertoire(user.id, b.id)).toBeUndefined();
    expect(db.deleteRepertoire(user.id, 9999)).toBe("not_found");
  });
});

describe("migration from the single-repertoire schema", () => {
  let dir: string | undefined;
  afterEach(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
    dir = undefined;
  });

  it("moves existing positions into a default repertoire, idempotently", () => {
    dir = mkdtempSync(path.join(tmpdir(), "cagliostro-migration-"));
    const file = path.join(dir, "old.db");

    // Build a database in the old schema, with two users' positions.
    const old = new DatabaseSync(file);
    old.exec(`
      CREATE TABLE users (
        id INTEGER PRIMARY KEY,
        lichess_id TEXT NOT NULL UNIQUE,
        username TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE TABLE repertoire (
        user_id INTEGER NOT NULL REFERENCES users(id),
        fen3 TEXT NOT NULL,
        fen4 TEXT NOT NULL,
        my_move TEXT NOT NULL,
        best_move TEXT,
        depth INTEGER,
        PRIMARY KEY (user_id, fen3)
      );
      INSERT INTO users VALUES (1, 'alice', 'Alice', 1), (2, 'bob', 'Bob', 1);
    `);
    const insert = old.prepare(
      "INSERT INTO repertoire VALUES (?, ?, ?, ?, ?, ?)",
    );
    insert.run(1, START.split(" ").slice(0, 3).join(" "), START, "c2c4", "e2e4", 40);
    insert.run(1, AFTER_E4.split(" ").slice(0, 3).join(" "), AFTER_E4, "c7c5", null, null);
    insert.run(2, START.split(" ").slice(0, 3).join(" "), START, "d2d4", null, null);
    old.close();

    const db = new Db(file);
    const aliceReps = db.listRepertoires(1);
    expect(aliceReps).toHaveLength(1);
    expect(aliceReps[0].name).toBe("My repertoire");
    expect(aliceReps[0].positionCount).toBe(2);
    expect(db.getRepertoire(1, aliceReps[0].id)).toContainEqual([START, "c2c4", "e2e4", 40]);
    const bobReps = db.listRepertoires(2);
    expect(bobReps).toHaveLength(1);
    expect(db.getRepertoire(2, bobReps[0].id)).toEqual([[START, "d2d4", null, null]]);

    // Reopening runs the migration again: no duplicates, data intact.
    const db2 = new Db(file);
    expect(db2.listRepertoires(1)).toHaveLength(1);
    expect(db2.listRepertoires(1)[0].positionCount).toBe(2);
    expect(db2.listRepertoires(2)).toHaveLength(1);
  });

  it("works on a fresh database file", () => {
    dir = mkdtempSync(path.join(tmpdir(), "cagliostro-fresh-"));
    const db = new Db(path.join(dir, "new.db"));
    const user = db.upsertUser("alice", "Alice");
    const def = db.ensureDefaultRepertoire(user.id);
    expect(db.setMyMove(user.id, def.id, START, "c2c4")).toBe(true);
    expect(db.getRepertoire(user.id, def.id)).toEqual([[START, "c2c4", null, null]]);
  });
});
