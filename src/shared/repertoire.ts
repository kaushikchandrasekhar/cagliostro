/**
 * Repertoire data model and lookup.
 *
 * A repertoire maps a position (first four FEN fields: board, turn,
 * castling, en passant) to [myMoveUci, bestMoveUci, depth].
 *
 * En-passant subtlety: some tools (including the original Cagliostro Go
 * program) always write the en-passant square after a double pawn push,
 * while chess libraries usually write "-" when no en-passant capture is
 * legal. The same position can therefore appear under two different keys.
 * Lookup indexes by the first three FEN fields and matches across
 * en-passant variants, preferring an exact en-passant match. Never store
 * both variants of one position.
 */

export type RepertoireEntry = {
  myMove: string;
  bestMove: string | null;
  depth: number | null;
};

/** Row as stored/transferred: [fen4, myMove, bestMove, depth]. */
export type RepertoireRow = [string, string, string | null, number | null];

/** First four fields of a FEN. */
export function fen4(fen: string): string {
  return fen.trim().split(/\s+/).slice(0, 4).join(" ");
}

/** First three fields of a FEN — the en-passant-insensitive index key. */
export function fen3(fen: string): string {
  return fen.trim().split(/\s+/).slice(0, 3).join(" ");
}

/** The en-passant field of a FEN ("-" or a square like "e6"). */
export function epField(fen: string): string {
  return fen.trim().split(/\s+/)[3] ?? "-";
}

export class RepertoireIndex {
  /** fen3 -> (epField -> entry with its stored fen4 key) */
  private byFen3 = new Map<string, Map<string, { key: string; entry: RepertoireEntry }>>();

  constructor(rows: RepertoireRow[] = []) {
    for (const row of rows) this.set(row[0], { myMove: row[1], bestMove: row[2], depth: row[3] });
  }

  get size(): number {
    let n = 0;
    for (const variants of this.byFen3.values()) n += variants.size;
    return n;
  }

  /**
   * Look up a position by full FEN or fen4, matching across en-passant
   * variants. Returns the stored key alongside the entry so callers can
   * update the existing row instead of creating a variant duplicate.
   */
  lookup(fen: string): { key: string; entry: RepertoireEntry } | undefined {
    const variants = this.byFen3.get(fen3(fen));
    if (!variants) return undefined;
    return variants.get(epField(fen)) ?? variants.values().next().value;
  }

  /** Insert or replace the entry for a position, collapsing ep variants. */
  set(key: string, entry: RepertoireEntry): void {
    const k3 = fen3(key);
    let variants = this.byFen3.get(k3);
    if (!variants) {
      variants = new Map();
      this.byFen3.set(k3, variants);
    }
    // One row per position: drop any other en-passant variant.
    variants.clear();
    variants.set(epField(key), { key: fen4(key), entry });
  }

  rows(): RepertoireRow[] {
    const out: RepertoireRow[] = [];
    for (const variants of this.byFen3.values()) {
      for (const { key, entry } of variants.values()) {
        out.push([key, entry.myMove, entry.bestMove, entry.depth]);
      }
    }
    return out;
  }

  /** Export in the interchange format: { fen4: [myMove, bestMove, depth] }. */
  toJson(): Record<string, [string, string | null, number | null]> {
    const out: Record<string, [string, string | null, number | null]> = {};
    for (const [key, myMove, bestMove, depth] of this.rows()) {
      out[key] = [myMove, bestMove, depth];
    }
    return out;
  }
}

/**
 * Parse the interchange format ({ fen4: [myMove, bestMove, depth] }) into
 * rows. Tolerates missing bestMove/depth. Throws on malformed input.
 */
export function parseRepertoireJson(text: string): RepertoireRow[] {
  const data: unknown = JSON.parse(text);
  if (typeof data !== "object" || data === null || Array.isArray(data)) {
    throw new Error("Repertoire file must be a JSON object mapping FEN to [myMove, bestMove, depth].");
  }
  const rows: RepertoireRow[] = [];
  for (const [key, value] of Object.entries(data as Record<string, unknown>)) {
    if (!Array.isArray(value) || typeof value[0] !== "string") {
      throw new Error(`Invalid entry for "${key}": expected [myMove, bestMove, depth].`);
    }
    const [myMove, bestMove, depth] = value as [string, unknown, unknown];
    rows.push([
      fen4(key),
      myMove,
      typeof bestMove === "string" ? bestMove : null,
      typeof depth === "number" ? depth : null,
    ]);
  }
  return rows;
}

/**
 * Lichess explorer sometimes returns castling as king-to-rook UCI
 * (e1h1/e8h8/e1a1/e8a8). Normalize to king-to-destination.
 */
export function normalizeCastleUci(uci: string): string {
  switch (uci) {
    case "e1h1": return "e1g1";
    case "e8h8": return "e8g8";
    case "e1a1": return "e1c1";
    case "e8a8": return "e8c8";
    default: return uci;
  }
}

export type WeightedMove = { uci: string; games: number };

/**
 * Pick a move weighted by game counts. `rand` is injectable for tests.
 * Returns undefined when there are no moves or zero total games.
 */
export function weightedSample<T extends WeightedMove>(
  moves: T[],
  rand: () => number = Math.random,
): T | undefined {
  const total = moves.reduce((sum, m) => sum + m.games, 0);
  if (total <= 0) return undefined;
  let r = rand() * total;
  for (const move of moves) {
    r -= move.games;
    if (r < 0) return move;
  }
  return moves[moves.length - 1];
}
