import { Chessground } from "chessground";
import type { Api as ChessgroundApi } from "chessground/api";
import type { Key } from "chessground/types";
import { Chess, makeUci, parseUci } from "chessops";
import { normalizeMove } from "chessops/chess";
import { makeFen, parseFen } from "chessops/fen";
import { makeSan, parseSan } from "chessops/san";
import { chessgroundDests } from "chessops/compat";
import {
  RepertoireIndex,
  fen4,
  normalizeCastleUci,
  parseRepertoireJson,
  weightedSample,
  type RepertoireRow,
} from "../shared/repertoire.js";
import { maiaMove } from "./maia.js";
import { StockfishEngine, type EngineLine } from "./stockfish.js";

import "chessground/assets/chessground.base.css";
import "chessground/assets/chessground.brown.css";
import "chessground/assets/chessground.cburnett.css";
import "./style.css";

// ---------- settings (localStorage for v1) ----------

type Settings = {
  maiaRating: number;
  maiaTakeover: "all" | "1800" | "strict";
  engineLines: number;
  engineMaxDepth: number | null;
  useCache: boolean;
  color: "white" | "black" | "both";
};

const settings: Settings = {
  maiaRating: 2000,
  maiaTakeover: "all",
  engineLines: 3,
  engineMaxDepth: 22,
  useCache: true,
  color: "white",
  ...JSON.parse(localStorage.getItem("cagliostro-settings") ?? "{}"),
};
const saveSettings = () => localStorage.setItem("cagliostro-settings", JSON.stringify(settings));

// ---------- DOM ----------

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const statusEl = $("status");
const deviationEl = $("deviation");
const moveListEl = $<HTMLOListElement>("move-list");
const repertoirePanel = $("repertoire-panel");
const opponentBar = $("opponent-bar");
const youBar = $("you-bar");

// ---------- state ----------

let username: string | null = null;
let repertoire = new RepertoireIndex();

type RepertoireMeta = {
  id: number;
  name: string;
  color: "white" | "black" | null;
  positionCount: number;
};
let repertoires: RepertoireMeta[] = [];
let selectedRepertoireId: number | null = null;

function selectedRepertoire(): RepertoireMeta | undefined {
  return repertoires.find((r) => r.id === selectedRepertoireId);
}
let pos: Chess = Chess.default();
let startFen = makeFen(pos.toSetup());
let history: { fen: string; san: string; uci: string }[] = [];
let repCount = 1;
let orientation: "white" | "black" = "white";
let busy = false; // opponent reply in flight
let armSetMyMove = false;
let lastOpponentLabel = "Opponent";

const engine = new StockfishEngine();
let engineOn = false;
let analysisToken = 0;

const cg: ChessgroundApi = Chessground($("board"), {
  movable: { free: false, events: { after: onBoardMove } },
  animation: { enabled: true, duration: 110 },
  drawable: { enabled: true, visible: true },
});

// ---------- helpers ----------

function setStatus(text: string): void {
  statusEl.textContent = text;
}

function currentFen(): string {
  return makeFen(pos.toSetup());
}

function userColor(): "white" | "black" | null {
  return settings.color === "both" ? null : settings.color;
}

function isUserTurn(): boolean {
  const color = userColor();
  return color === null || pos.turn === color;
}

function legalUciSet(): Set<string> {
  const set = new Set<string>();
  for (const [from, dests] of pos.allDests()) {
    for (const to of dests) {
      const move = normalizeMove(pos, { from, to });
      set.add(makeUci(move));
      // promotions
      const piece = pos.board.get(from);
      if (piece?.role === "pawn" && (to >= 56 || to < 8)) {
        for (const promotion of ["queen", "rook", "bishop", "knight"] as const) {
          set.add(makeUci({ from, to, promotion }));
        }
      }
    }
  }
  return set;
}

function sanOf(uci: string): string {
  const move = parseUci(normalizeCastleUci(uci));
  if (!move) return uci;
  try {
    return makeSan(pos, normalizeMove(pos, move));
  } catch {
    return uci;
  }
}

function renderBoard(lastMove?: [Key, Key]): void {
  cg.set({
    fen: currentFen(),
    orientation,
    turnColor: pos.turn,
    check: pos.isCheck() ? pos.turn : false,
    lastMove,
    movable: {
      free: false,
      color: isUserTurn() && !busy ? pos.turn : undefined,
      dests: chessgroundDests(pos),
    },
  });
  opponentBar.textContent =
    settings.color === "both" ? "Both sides" : lastOpponentLabel;
  youBar.textContent = settings.color === "both" ? "" : `You (${settings.color})`;
}

function renderMoveList(): void {
  moveListEl.innerHTML = "";
  history.forEach((entry, i) => {
    const li = document.createElement("li");
    li.value = Math.floor(i / 2) + 1;
    li.textContent = (i % 2 === 0 ? "" : "… ") + entry.san;
    if (i === history.length - 1) li.className = "current";
    moveListEl.appendChild(li);
  });
  moveListEl.scrollTop = moveListEl.scrollHeight;
}

function renderRepertoirePanel(): void {
  if (!username) {
    repertoirePanel.innerHTML =
      'Log in with Lichess to use your repertoire. ' +
      '<a href="/auth/login">Log in</a> — guests can still train against the masters database and Maia.';
    return;
  }
  const hit = repertoire.lookup(currentFen());
  if (!hit) {
    repertoirePanel.textContent =
      repertoire.size === 0
        ? `"${selectedRepertoire()?.name ?? "This repertoire"}" is empty. Import a repertoire file, or play a move and save it as your move.`
        : "Not in this repertoire.";
    return;
  }
  const parts = [`Your move: ${sanOf(hit.entry.myMove)}`];
  if (hit.entry.bestMove) parts.push(`best: ${sanOf(hit.entry.bestMove)}`);
  if (hit.entry.depth != null) parts.push(`depth ${hit.entry.depth}`);
  repertoirePanel.textContent = parts.join(" · ");
}

function renderAll(lastMove?: [Key, Key]): void {
  renderBoard(lastMove);
  renderMoveList();
  renderRepertoirePanel();
  $("rep-count").textContent = String(repCount);
  void maybeAnalyze();
}

// ---------- playing moves ----------

function playUci(uci: string): boolean {
  const move = parseUci(normalizeCastleUci(uci));
  if (!move) return false;
  const normalized = normalizeMove(pos, move);
  if (!pos.isLegal(normalized)) return false;
  const san = makeSan(pos, normalized);
  pos.play(normalized);
  history.push({ fen: currentFen(), san, uci: makeUci(normalized) });
  return true;
}

function lastMoveKeys(): [Key, Key] | undefined {
  const last = history[history.length - 1];
  if (!last) return undefined;
  return [last.uci.slice(0, 2) as Key, last.uci.slice(2, 4) as Key];
}

async function onBoardMove(orig: Key, dest: Key): Promise<void> {
  const piece = pos.board.get(parseSquare(orig));
  const isPromotion =
    piece?.role === "pawn" && (dest[1] === "8" || dest[1] === "1");
  let uci = `${orig}${dest}`;
  if (isPromotion) {
    const promotion = await pickPromotion();
    if (!promotion) {
      renderAll(lastMoveKeys());
      return;
    }
    uci += promotion;
  }
  await userMove(uci);
}

function parseSquare(key: Key): number {
  return (key.charCodeAt(0) - 97) + (Number(key[1]) - 1) * 8;
}

function pickPromotion(): Promise<string | null> {
  return new Promise((resolve) => {
    const box = $("promotion");
    box.innerHTML = "";
    box.classList.remove("hidden");
    for (const [letter, glyph] of [["q", "♕"], ["r", "♖"], ["b", "♗"], ["n", "♘"]] as const) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.textContent = glyph;
      btn.onclick = () => {
        box.classList.add("hidden");
        resolve(letter);
      };
      box.appendChild(btn);
    }
    box.onclick = (e) => {
      if (e.target === box) {
        box.classList.add("hidden");
        resolve(null);
      }
    };
  });
}

async function userMove(uci: string): Promise<void> {
  if (busy) return;
  const fenBefore = currentFen();
  const hit = username ? repertoire.lookup(fenBefore) : undefined;
  if (!playUci(uci)) {
    setStatus(`Illegal move: ${uci}`);
    renderAll(lastMoveKeys());
    return;
  }
  hideDeviation();
  if (armSetMyMove) {
    armSetMyMove = false;
    await saveMyMove(fenBefore, uci);
  } else if (hit && normalizeCastleUci(uci) !== normalizeCastleUci(hit.entry.myMove)) {
    showDeviation(fenBefore, uci, hit.entry.myMove);
  }
  renderAll(lastMoveKeys());
  await maybeOpponentReply();
}

function showDeviation(fenBefore: string, playedUci: string, repertoireUci: string): void {
  const before = Chess.fromSetup(parseFen(fenBefore).unwrap()).unwrap();
  const repertoireSan = (() => {
    const m = parseUci(repertoireUci);
    return m ? makeSan(before, normalizeMove(before, m)) : repertoireUci;
  })();
  deviationEl.innerHTML = "";
  deviationEl.classList.remove("hidden");
  const text = document.createElement("span");
  text.textContent = `Deviation — your repertoire move is ${repertoireSan}.`;
  const takeBack = document.createElement("button");
  takeBack.type = "button";
  takeBack.textContent = "Take back";
  takeBack.onclick = () => {
    undoPlies(1);
    hideDeviation();
  };
  const save = document.createElement("button");
  save.type = "button";
  save.textContent = "Save played move as my move";
  save.onclick = async () => {
    await saveMyMove(fenBefore, playedUci);
    hideDeviation();
    renderRepertoirePanel();
  };
  deviationEl.append(text, takeBack, save);
}

function hideDeviation(): void {
  deviationEl.classList.add("hidden");
  deviationEl.innerHTML = "";
}

async function saveMyMove(fen: string, uci: string): Promise<void> {
  if (!username) {
    setStatus("Log in to save repertoire moves.");
    return;
  }
  if (selectedRepertoireId === null) {
    setStatus("No repertoire selected.");
    return;
  }
  const res = await fetch(`/api/repertoires/${selectedRepertoireId}/move`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ fen: fen4(fen), myMove: normalizeCastleUci(uci) }),
  });
  if (!res.ok) {
    setStatus("Could not save your move.");
    return;
  }
  const existing = repertoire.lookup(fen);
  repertoire.set(existing?.key ?? fen4(fen), {
    myMove: normalizeCastleUci(uci),
    bestMove: existing?.entry.bestMove ?? null,
    depth: existing?.entry.depth ?? null,
  });
  setStatus("Saved as your move.");
}

// ---------- opponent replies ----------

type Tier = { label: string; db: "lichess" | "masters"; ratings?: string };
const TIERS: Tier[] = [
  { label: "2000+", db: "lichess", ratings: "2000,2200,2500" },
  { label: "1800+", db: "lichess", ratings: "1800,2000,2200,2500" },
  { label: "all ratings", db: "lichess" },
  { label: "masters", db: "masters" },
];

function tierLimit(): number {
  // How many tiers to try before Maia, per the takeover setting.
  if (settings.maiaTakeover === "strict") return 1;
  if (settings.maiaTakeover === "1800") return 2;
  return TIERS.length;
}

type ExplorerMove = { uci: string; san: string; games: number };

async function explorerMoves(tier: Tier, fen: string): Promise<ExplorerMove[] | null> {
  const params = new URLSearchParams({ db: tier.db, fen });
  if (tier.ratings) params.set("ratings", tier.ratings);
  const res = await fetch(`/api/explorer?${params}`);
  if (!res.ok) return null; // login required / rate limited / unavailable: widen
  const data = (await res.json()) as {
    moves: { uci: string; san: string; white: number; draws: number; black: number }[];
  };
  return data.moves.map((m) => ({
    uci: normalizeCastleUci(m.uci),
    san: m.san,
    games: m.white + m.draws + m.black,
  }));
}

async function opponentReply(): Promise<void> {
  const fen = currentFen();
  const legal = legalUciSet();
  const limit = tierLimit();
  for (let i = 0; i < limit; i++) {
    const tier = TIERS[i];
    const moves = (await explorerMoves(tier, fen))?.filter((m) => legal.has(m.uci));
    if (!moves) continue;
    const total = moves.reduce((sum, m) => sum + m.games, 0);
    if (total < 2) continue;
    const chosen = weightedSample(moves);
    if (!chosen) continue;
    lastOpponentLabel = `${tier.label} database`;
    setStatus(`${chosen.san} — ${tier.label} · ${total.toLocaleString()} games`);
    playUci(chosen.uci);
    return;
  }

  // Out of book: Maia.
  try {
    setStatus("Out of book — Maia is thinking…");
    const result = await maiaMove(pos, settings.maiaRating, legal, (fraction) => {
      setStatus(`Downloading Maia model… ${Math.round(fraction * 100)}%`);
    });
    lastOpponentLabel = `Maia ${settings.maiaRating}`;
    const top = result.candidates
      .map((c) => `${sanOf(c.uci)} ${Math.round(c.probability * 100)}%`)
      .join(" · ");
    setStatus(`Maia ${settings.maiaRating}: ${top}`);
    playUci(result.uci);
  } catch (err) {
    setStatus(
      `Out of book, and Maia could not move (${err instanceof Error ? err.message : "unknown error"}). ` +
        "Undo, restart, or switch to both-sides mode.",
    );
  }
}

async function maybeOpponentReply(): Promise<void> {
  if (settings.color === "both" || isUserTurn() || pos.isEnd()) return;
  busy = true;
  renderBoard(lastMoveKeys());
  try {
    await opponentReply();
  } finally {
    busy = false;
    renderAll(lastMoveKeys());
  }
}

// ---------- session controls ----------

function resetTo(fen: string): void {
  const setup = parseFen(fen);
  if (setup.isErr) {
    setStatus("That FEN could not be parsed.");
    return;
  }
  const created = Chess.fromSetup(setup.value);
  if (created.isErr) {
    setStatus("That FEN is not a legal position.");
    return;
  }
  pos = created.value;
  startFen = currentFen();
  history = [];
  hideDeviation();
  setStatus("");
  renderAll();
  void maybeOpponentReply();
}

function undoPlies(n: number): void {
  const target = Math.max(0, history.length - n);
  const fen = target === 0 ? startFen : history[target - 1].fen;
  pos = Chess.fromSetup(parseFen(fen).unwrap()).unwrap();
  history = history.slice(0, target);
  hideDeviation();
  renderAll(lastMoveKeys());
}

// ---------- Stockfish analysis ----------

type DisplayLine = { cp: number | null; mate: number | null; pv: string[] };

function whiteRelative(line: DisplayLine, turn: "white" | "black"): DisplayLine {
  if (turn === "white") return line;
  return {
    cp: line.cp === null ? null : -line.cp,
    mate: line.mate === null ? null : -line.mate,
    pv: line.pv,
  };
}

function scoreText(line: DisplayLine): string {
  if (line.mate !== null) return line.mate > 0 ? `M${line.mate}` : `-M${Math.abs(line.mate)}`;
  if (line.cp !== null) return (line.cp >= 0 ? "+" : "") + (line.cp / 100).toFixed(2);
  return "?";
}

function pvToSan(fen: string, pv: string[], max = 12): string {
  const clone = Chess.fromSetup(parseFen(fen).unwrap()).unwrap();
  const sans: string[] = [];
  for (const uci of pv.slice(0, max)) {
    const move = parseUci(normalizeCastleUci(uci));
    if (!move) break;
    const normalized = normalizeMove(clone, move);
    if (!clone.isLegal(normalized)) break;
    sans.push(makeSan(clone, normalized));
    clone.play(normalized);
  }
  return sans.join(" ");
}

function renderEngine(
  meta: string,
  lines: DisplayLine[],
  fen: string,
  showReanalyze: boolean,
): void {
  $("engine-meta").textContent = meta;
  const box = $("engine-lines");
  box.innerHTML = "";
  lines.forEach((line) => {
    const div = document.createElement("div");
    div.className = "line";
    const score = document.createElement("span");
    score.className = "score";
    score.textContent = scoreText(line);
    div.append(score, document.createTextNode(pvToSan(fen, line.pv)));
    div.title = "Play the first move of this line";
    div.onclick = () => {
      if (isUserTurn() && line.pv[0]) void userMove(line.pv[0]);
    };
    box.appendChild(div);
  });
  $("reanalyze-btn").classList.toggle("hidden", !showReanalyze);

  // Eval bar + graded arrows.
  const bar = $("eval-bar");
  bar.classList.remove("hidden");
  const best = lines[0];
  let whiteShare = 0.5;
  if (best) {
    if (best.mate !== null) whiteShare = best.mate > 0 ? 1 : 0;
    else if (best.cp !== null) whiteShare = 1 / (1 + Math.exp(-best.cp / 300));
  }
  $("eval-bar-white").style.height = `${whiteShare * 100}%`;
  $("eval-bar-label").textContent = best ? scoreText(best) : "";
  bar.classList.toggle("black-better", whiteShare < 0.5);

  const seen = new Set<string>();
  const shapes = lines
    .filter((line) => {
      const first = line.pv[0];
      if (!first || seen.has(first)) return false;
      seen.add(first);
      return true;
    })
    .map((line, i) => ({
      orig: line.pv[0].slice(0, 2) as Key,
      dest: line.pv[0].slice(2, 4) as Key,
      brush: i === 0 ? "green" : i === 1 ? "paleGreen" : "paleBlue",
    }));
  cg.set({ drawable: { autoShapes: shapes } });
}

function clearEngineDisplay(): void {
  $("eval-bar").classList.add("hidden");
  cg.set({ drawable: { autoShapes: [] } });
}

async function maybeAnalyze(forceLocal = false): Promise<void> {
  if (!engineOn) return;
  const token = ++analysisToken;
  const fen = currentFen();
  const turn = pos.turn;
  const cap = settings.engineMaxDepth;

  if (settings.useCache && !forceLocal) {
    // App cache first, then Lichess cloud; depth >= 40 (or >= cap) is
    // served without running the engine.
    for (const url of [
      `/api/eval?fen=${encodeURIComponent(fen)}`,
      `/api/cloud-eval?fen=${encodeURIComponent(fen)}&multiPv=${settings.engineLines}`,
    ]) {
      try {
        const res = await fetch(url);
        if (!res.ok) continue;
        const data = (await res.json()) as { depth: number; lines: DisplayLine[]; source: string };
        if (token !== analysisToken) return;
        if (data.depth >= 40 || (cap !== null && data.depth >= cap)) {
          const label = data.source === "lichess-cloud" ? "Lichess cloud" : "Cached";
          renderEngine(
            `${label} · depth ${data.depth} · engine idle`,
            data.lines.slice(0, settings.engineLines),
            fen,
            true,
          );
          return;
        }
      } catch {
        // fall through to local search
      }
    }
    if (token !== analysisToken) return;
  }

  renderEngine("Stockfish starting…", [], fen, false);
  try {
    await engine.analyze(
      fen,
      { multiPv: settings.engineLines, maxDepth: cap },
      (update) => {
        if (token !== analysisToken) return;
        const lines = update.lines.map((l: EngineLine) =>
          whiteRelative({ cp: l.cp, mate: l.mate, pv: l.pv }, turn),
        );
        const meta =
          cap !== null && update.done
            ? `depth ${update.depth}/${cap} · done`
            : `depth ${update.depth}${cap !== null ? `/${cap}` : ""}`;
        renderEngine(meta, lines, fen, false);
        if (update.done && username && update.depth >= 16) {
          void fetch("/api/eval", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ fen: fen4(fen), depth: update.depth, lines }),
          }).catch(() => undefined);
        }
      },
    );
  } catch (err) {
    if (token !== analysisToken) return;
    renderEngine(
      `Stockfish couldn't load: ${err instanceof Error ? err.message : "unknown error"}`,
      [],
      fen,
      true,
    );
  }
}

// ---------- wiring ----------

function initControls(): void {
  const colorSelect = $<HTMLSelectElement>("color-select");
  colorSelect.value = settings.color;
  orientation = settings.color === "black" ? "black" : "white";
  colorSelect.onchange = () => {
    settings.color = colorSelect.value as Settings["color"];
    saveSettings();
    orientation = settings.color === "black" ? "black" : "white";
    renderAll(lastMoveKeys());
    void maybeOpponentReply();
  };

  $("flip-btn").onclick = () => {
    orientation = orientation === "white" ? "black" : "white";
    renderBoard(lastMoveKeys());
  };
  $("skip-btn").onclick = async () => {
    if (busy || settings.color === "both") return;
    busy = true;
    try {
      await opponentReply(); // opponent moves for the side to move
      renderAll(lastMoveKeys());
      await opponentReply(); // ...and replies, returning the turn
    } finally {
      busy = false;
      renderAll(lastMoveKeys());
    }
  };
  $("undo-btn").onclick = () => undoPlies(settings.color === "both" ? 1 : 2);
  $("repeat-btn").onclick = () => {
    repCount++;
    resetTo(startFen);
  };
  $("standard-btn").onclick = () => {
    repCount = 1;
    resetTo(makeFen(Chess.default().toSetup()));
  };

  $<HTMLFormElement>("move-form").onsubmit = async (e) => {
    e.preventDefault();
    const input = $<HTMLInputElement>("move-input");
    const text = input.value.trim();
    input.value = "";
    if (!text) return;
    if (text === "s" || text === "skip") return $("skip-btn").click();
    if (text === "r" || text === "repeat") return $("repeat-btn").click();
    if (text === "u") {
      armSetMyMove = true;
      setStatus("Play a move to save it as your repertoire move for this position.");
      return;
    }
    if (text.startsWith("u ")) {
      const move = parseMoveText(text.slice(2).trim());
      if (move) await saveMyMove(currentFen(), move);
      else setStatus("Could not parse that move.");
      renderRepertoirePanel();
      return;
    }
    const move = parseMoveText(text);
    if (!move) {
      setStatus(`Could not parse "${text}" as a move.`);
      return;
    }
    await userMove(move);
  };

  $("fen-load-btn").onclick = () => {
    const fen = $<HTMLInputElement>("fen-input").value.trim();
    if (fen) {
      repCount = 1;
      resetTo(fen);
    }
  };
  $("fen-copy-btn").onclick = async (e) => {
    const btn = e.currentTarget as HTMLButtonElement;
    try {
      await navigator.clipboard.writeText(currentFen());
      btn.textContent = "Copied ✓";
    } catch {
      $<HTMLInputElement>("fen-input").value = currentFen();
      btn.textContent = "Copy failed — FEN in box";
    }
    setTimeout(() => (btn.textContent = "Copy FEN"), 1500);
  };

  $("set-move-btn").onclick = () => {
    armSetMyMove = true;
    setStatus("Play a move to save it as your repertoire move for this position.");
  };

  $<HTMLInputElement>("import-input").onchange = async (e) => {
    const file = (e.target as HTMLInputElement).files?.[0];
    if (!file) return;
    if (!username) {
      setStatus("Log in to import a repertoire.");
      return;
    }
    try {
      const rows: RepertoireRow[] = parseRepertoireJson(await file.text());
      const name = selectedRepertoire()?.name ?? "your repertoire";
      const replace = repertoire.size === 0 || confirm(
        `Import ${rows.length} positions into "${name}"? OK replaces it, Cancel merges into it.`,
      );
      const res = await fetch(`/api/repertoires/${selectedRepertoireId}/import`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ rows, replace }),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const { count } = (await res.json()) as { count: number };
      await loadRepertoire();
      setStatus(`Imported. "${name}" now holds ${count.toLocaleString()} positions.`);
      renderRepertoirePanel();
    } catch (err) {
      setStatus(`Import failed: ${err instanceof Error ? err.message : "unknown error"}`);
    }
  };

  $("export-btn").onclick = () => {
    const blob = new Blob([JSON.stringify(repertoire.toJson())], { type: "application/json" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    const slug = (selectedRepertoire()?.name ?? "repertoire")
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-|-$/g, "");
    a.download = `cagliostro-${slug || "repertoire"}.json`;
    a.click();
    URL.revokeObjectURL(a.href);
  };

  // Engine
  const toggle = $<HTMLInputElement>("engine-toggle");
  toggle.onchange = () => {
    engineOn = toggle.checked;
    $("engine-panel").classList.toggle("hidden", !engineOn);
    if (engineOn) void maybeAnalyze();
    else {
      analysisToken++;
      engine.stop();
      clearEngineDisplay();
    }
  };
  $("reanalyze-btn").onclick = () => void maybeAnalyze(true);

  // Settings
  const rating = $<HTMLInputElement>("maia-rating");
  rating.value = String(settings.maiaRating);
  $("maia-rating-value").textContent = String(settings.maiaRating);
  rating.oninput = () => {
    settings.maiaRating = Number(rating.value);
    $("maia-rating-value").textContent = rating.value;
    saveSettings();
  };
  const takeover = $<HTMLSelectElement>("maia-takeover");
  takeover.value = settings.maiaTakeover;
  takeover.onchange = () => {
    settings.maiaTakeover = takeover.value as Settings["maiaTakeover"];
    saveSettings();
  };
  const linesCount = $<HTMLSelectElement>("engine-lines-count");
  linesCount.value = String(settings.engineLines);
  linesCount.onchange = () => {
    settings.engineLines = Number(linesCount.value);
    saveSettings();
    void maybeAnalyze();
  };
  const maxDepth = $<HTMLSelectElement>("engine-max-depth");
  maxDepth.value = settings.engineMaxDepth === null ? "" : String(settings.engineMaxDepth);
  maxDepth.onchange = () => {
    settings.engineMaxDepth = maxDepth.value === "" ? null : Number(maxDepth.value);
    saveSettings();
    void maybeAnalyze();
  };
  const useCache = $<HTMLInputElement>("use-cache");
  useCache.checked = settings.useCache;
  useCache.onchange = () => {
    settings.useCache = useCache.checked;
    saveSettings();
    void maybeAnalyze();
  };
}

function parseMoveText(text: string): string | null {
  const uci = parseUci(normalizeCastleUci(text.toLowerCase()));
  if (uci && pos.isLegal(normalizeMove(pos, uci))) return makeUci(normalizeMove(pos, uci));
  const san = parseSan(pos, text);
  if (san) return makeUci(normalizeMove(pos, san));
  return null;
}

async function loadRepertoire(): Promise<void> {
  if (selectedRepertoireId === null) {
    repertoire = new RepertoireIndex();
    return;
  }
  const res = await fetch(`/api/repertoires/${selectedRepertoireId}/positions`);
  if (!res.ok) return;
  const { rows } = (await res.json()) as { rows: RepertoireRow[] };
  repertoire = new RepertoireIndex(rows);
  const meta = selectedRepertoire();
  if (meta) meta.positionCount = repertoire.size;
  renderRepertoireSwitcher();
}

function renderRepertoireSwitcher(): void {
  const switcher = $("repertoire-switcher");
  switcher.classList.toggle("hidden", !username);
  const select = $<HTMLSelectElement>("repertoire-select");
  select.innerHTML = "";
  for (const r of repertoires) {
    const option = document.createElement("option");
    option.value = String(r.id);
    option.textContent =
      r.name + (r.color ? ` (${r.color})` : "") + ` — ${r.positionCount.toLocaleString()}`;
    option.selected = r.id === selectedRepertoireId;
    select.appendChild(option);
  }
  $<HTMLButtonElement>("repertoire-delete-btn").disabled = repertoires.length <= 1;
}

async function selectRepertoire(id: number): Promise<void> {
  selectedRepertoireId = id;
  localStorage.setItem("cagliostro-repertoire-id", String(id));
  await loadRepertoire();
  const meta = selectedRepertoire();
  setStatus(
    meta
      ? `Repertoire "${meta.name}": ${repertoire.size.toLocaleString()} positions.`
      : "",
  );
  renderRepertoirePanel();
}

async function loadRepertoires(): Promise<void> {
  const res = await fetch("/api/repertoires");
  if (!res.ok) return;
  ({ repertoires } = (await res.json()) as { repertoires: RepertoireMeta[] });
  const stored = Number(localStorage.getItem("cagliostro-repertoire-id"));
  const initial =
    repertoires.find((r) => r.id === stored) ?? repertoires[0];
  selectedRepertoireId = initial ? initial.id : null;
  renderRepertoireSwitcher();
  await loadRepertoire();
}

function initRepertoireSwitcher(): void {
  $<HTMLSelectElement>("repertoire-select").onchange = async (e) => {
    await selectRepertoire(Number((e.target as HTMLSelectElement).value));
  };
  $("repertoire-new-btn").onclick = async () => {
    const name = prompt("Name for the new repertoire:")?.trim();
    if (!name) return;
    const res = await fetch("/api/repertoires", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name }),
    });
    if (!res.ok) {
      setStatus("Could not create repertoire.");
      return;
    }
    const { repertoire: created } = (await res.json()) as { repertoire: RepertoireMeta };
    repertoires.push(created);
    await selectRepertoire(created.id);
  };
  $("repertoire-rename-btn").onclick = async () => {
    const meta = selectedRepertoire();
    if (!meta) return;
    const name = prompt("Rename repertoire:", meta.name)?.trim();
    if (!name || name === meta.name) return;
    const res = await fetch(`/api/repertoires/${meta.id}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name, color: meta.color }),
    });
    if (!res.ok) {
      setStatus("Could not rename repertoire.");
      return;
    }
    meta.name = name;
    renderRepertoireSwitcher();
    setStatus(`Renamed to "${name}".`);
  };
  $("repertoire-delete-btn").onclick = async () => {
    const meta = selectedRepertoire();
    if (!meta || repertoires.length <= 1) return;
    if (
      !confirm(
        `Delete repertoire "${meta.name}" and its ${meta.positionCount.toLocaleString()} positions? This cannot be undone.`,
      )
    ) {
      return;
    }
    const res = await fetch(`/api/repertoires/${meta.id}`, { method: "DELETE" });
    if (!res.ok) {
      setStatus("Could not delete repertoire.");
      return;
    }
    repertoires = repertoires.filter((r) => r.id !== meta.id);
    await selectRepertoire(repertoires[0].id);
  };
}

async function init(): Promise<void> {
  initControls();
  initRepertoireSwitcher();
  const me = await fetch("/api/me");
  const userBox = $("user-box");
  if (me.ok) {
    username = ((await me.json()) as { username: string }).username;
    userBox.innerHTML = "";
    const name = document.createElement("span");
    name.textContent = username;
    const logout = document.createElement("button");
    logout.type = "button";
    logout.textContent = "Log out";
    logout.onclick = async () => {
      await fetch("/auth/logout", { method: "POST" });
      location.reload();
    };
    userBox.append(name, " ", logout);
    await loadRepertoires();
    if (repertoire.size > 0) {
      const meta = selectedRepertoire();
      setStatus(
        `Repertoire "${meta?.name ?? ""}" loaded: ${repertoire.size.toLocaleString()} positions.`,
      );
    }
  } else {
    userBox.innerHTML = '<a class="primary" href="/auth/login">Log in with Lichess</a>';
    if (new URLSearchParams(location.search).get("login") === "failed") {
      setStatus("Lichess login failed — please try again.");
    }
  }
  renderAll();
  void maybeOpponentReply();
}

void init();
