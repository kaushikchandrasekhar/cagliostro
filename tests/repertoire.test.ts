import { describe, expect, it } from "vitest";
import {
  RepertoireIndex,
  fen3,
  fen4,
  normalizeCastleUci,
  parseRepertoireJson,
  weightedSample,
} from "../src/shared/repertoire.js";

describe("fen keys", () => {
  it("extracts fen4 and fen3", () => {
    const fen = "rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq e3 0 1";
    expect(fen4(fen)).toBe("rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq e3");
    expect(fen3(fen)).toBe("rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq");
  });
});

describe("en-passant variant lookup", () => {
  // Stored with ep square (Go convention), looked up with "-" (chess.js).
  const stored = "rnbqkbnr/pppp1ppp/8/4p3/2P5/8/PP1PPPPP/RNBQKBNR w KQkq e6";
  const queried = "rnbqkbnr/pppp1ppp/8/4p3/2P5/8/PP1PPPPP/RNBQKBNR w KQkq - 0 2";

  it("matches a stored ep-square key from a dash query", () => {
    const index = new RepertoireIndex([[stored, "b1c3", "g2g3", 46]]);
    const hit = index.lookup(queried);
    expect(hit?.entry.myMove).toBe("b1c3");
    expect(hit?.key).toBe(stored);
  });

  it("matches a stored dash key from an ep-square query", () => {
    const index = new RepertoireIndex([[fen4(queried), "b1c3", null, null]]);
    expect(index.lookup(stored)?.entry.myMove).toBe("b1c3");
  });

  it("collapses variants on set instead of duplicating", () => {
    const index = new RepertoireIndex([[stored, "b1c3", "g2g3", 46]]);
    index.set(fen4(queried), { myMove: "g1f3", bestMove: "g2g3", depth: 46 });
    expect(index.size).toBe(1);
    expect(index.lookup(stored)?.entry.myMove).toBe("g1f3");
  });

  it("does not match a different position", () => {
    const index = new RepertoireIndex([[stored, "b1c3", null, null]]);
    expect(
      index.lookup("rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq -"),
    ).toBeUndefined();
  });
});

describe("parseRepertoireJson", () => {
  it("parses the interchange format", () => {
    const rows = parseRepertoireJson(
      JSON.stringify({ "8/8/8/8/8/8/8/K6k w - -": ["a1b1", null, 30] }),
    );
    expect(rows).toEqual([["8/8/8/8/8/8/8/K6k w - -", "a1b1", null, 30]]);
  });

  it("rejects malformed input", () => {
    expect(() => parseRepertoireJson("[1,2]")).toThrow();
    expect(() => parseRepertoireJson('{"x": [42]}')).toThrow();
  });
});

describe("weightedSample", () => {
  const moves = [
    { uci: "e2e4", games: 70 },
    { uci: "d2d4", games: 30 },
  ];
  it("picks proportionally to game counts", () => {
    expect(weightedSample(moves, () => 0.1)?.uci).toBe("e2e4");
    expect(weightedSample(moves, () => 0.69)?.uci).toBe("e2e4");
    expect(weightedSample(moves, () => 0.71)?.uci).toBe("d2d4");
    expect(weightedSample(moves, () => 0.999)?.uci).toBe("d2d4");
  });
  it("returns undefined for empty or zero-game lists", () => {
    expect(weightedSample([], () => 0.5)).toBeUndefined();
    expect(weightedSample([{ uci: "e2e4", games: 0 }], () => 0.5)).toBeUndefined();
  });
});

describe("normalizeCastleUci", () => {
  it("converts king-to-rook castling", () => {
    expect(normalizeCastleUci("e1h1")).toBe("e1g1");
    expect(normalizeCastleUci("e8a8")).toBe("e8c8");
    expect(normalizeCastleUci("e2e4")).toBe("e2e4");
  });
});
