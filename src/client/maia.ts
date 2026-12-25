/**
 * Maia opponent: human-like move prediction running in the browser.
 *
 * Uses the Lc0-format Maia ONNX models (one per rating bucket, 1100–1900),
 * fetched at setup time into /models/maia-<elo>.onnx (see
 * scripts/fetch-assets.mjs) and cached in IndexedDB after first download.
 * Input is the Lc0 112-plane board encoding from the side-to-move
 * perspective; output policy is over the 1858-move vocabulary.
 */
import type { Chess } from "chessops";
import { makeSquare } from "chessops";
import { POLICY_INDEX } from "./policyIndex.js";

export type MaiaCandidate = { uci: string; probability: number };
export type MaiaResult = { uci: string; candidates: MaiaCandidate[] };

const BUCKETS = [1100, 1200, 1300, 1400, 1500, 1600, 1700, 1800, 1900];

export function bucketForRating(rating: number): number {
  return BUCKETS.reduce((best, b) => (Math.abs(b - rating) < Math.abs(best - rating) ? b : best));
}

// --- IndexedDB model cache ---

function idb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open("cagliostro", 1);
    req.onupgradeneeded = () => req.result.createObjectStore("models");
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function idbGet(key: string): Promise<ArrayBuffer | undefined> {
  const db = await idb();
  return new Promise((resolve, reject) => {
    const req = db.transaction("models").objectStore("models").get(key);
    req.onsuccess = () => resolve(req.result as ArrayBuffer | undefined);
    req.onerror = () => reject(req.error);
  });
}

async function idbPut(key: string, value: ArrayBuffer): Promise<void> {
  const db = await idb();
  return new Promise((resolve, reject) => {
    const req = db.transaction("models", "readwrite").objectStore("models").put(value, key);
    req.onsuccess = () => resolve();
    req.onerror = () => reject(req.error);
  });
}

async function fetchModel(
  bucket: number,
  onProgress?: (fraction: number) => void,
): Promise<ArrayBuffer> {
  const cacheKey = `maia-${bucket}`;
  const cached = await idbGet(cacheKey).catch(() => undefined);
  if (cached && cached.byteLength > 100_000) return cached;

  const res = await fetch(`/models/maia-${bucket}.onnx`);
  if (!res.ok || !res.body) throw new Error(`Maia model download failed (HTTP ${res.status})`);
  const total = Number(res.headers.get("content-length") ?? 0);
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let received = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    received += value.length;
    if (total > 0) onProgress?.(received / total);
  }
  const buf = new Uint8Array(received);
  let offset = 0;
  for (const chunk of chunks) {
    buf.set(chunk, offset);
    offset += chunk.length;
  }
  if (buf.byteLength < 100_000) throw new Error("Maia model download looks truncated");
  await idbPut(cacheKey, buf.buffer).catch(() => undefined);
  return buf.buffer;
}

// --- Lc0 112-plane encoding (side-to-move perspective) ---

const ROLE_ORDER = ["pawn", "knight", "bishop", "rook", "queen", "king"] as const;

export function encodePosition(pos: Chess): Float32Array {
  const planes = new Float32Array(112 * 8 * 8);
  const flip = pos.turn === "black";
  for (const [square, piece] of pos.board) {
    const file = square % 8;
    let rank = Math.floor(square / 8); // 0 = rank 1
    if (flip) rank = 7 - rank;
    const own = piece.color === pos.turn;
    const plane = ROLE_ORDER.indexOf(piece.role) + (own ? 0 : 6);
    planes[plane * 64 + rank * 8 + file] = 1;
  }
  const us = pos.turn;
  const them = us === "white" ? "black" : "white";
  const fill = (plane: number, value: number) => planes.fill(value, plane * 64, plane * 64 + 64);
  // Castling rights squares are the rook squares in chessops.
  const rights = pos.castles.castlingRights;
  const has = (sq: string) => {
    for (const s of rights) if (makeSquare(s) === sq) return true;
    return false;
  };
  if (has(us === "white" ? "h1" : "h8")) fill(104, 1);
  if (has(us === "white" ? "a1" : "a8")) fill(105, 1);
  if (has(them === "white" ? "h1" : "h8")) fill(106, 1);
  if (has(them === "white" ? "a1" : "a8")) fill(107, 1);
  if (flip) fill(108, 1);
  fill(109, Math.min(pos.halfmoves, 100) / 100);
  fill(111, 1);
  return planes;
}

function mirrorUci(uci: string): string {
  return uci[0] + String(9 - Number(uci[1])) + uci[2] + String(9 - Number(uci[3])) + uci.slice(4);
}

// --- Inference ---

type OrtModule = typeof import("onnxruntime-web");
let ortPromise: Promise<OrtModule> | undefined;
const sessions = new Map<number, Promise<import("onnxruntime-web").InferenceSession>>();

async function loadOrt(): Promise<OrtModule> {
  if (!ortPromise) {
    ortPromise = import("onnxruntime-web").then((ort) => {
      ort.env.wasm.wasmPaths = "/ort/";
      ort.env.wasm.numThreads = 1;
      return ort;
    });
  }
  return ortPromise;
}

async function sessionFor(
  bucket: number,
  onProgress?: (fraction: number) => void,
): Promise<import("onnxruntime-web").InferenceSession> {
  let pending = sessions.get(bucket);
  if (!pending) {
    pending = (async () => {
      const [ort, model] = await Promise.all([loadOrt(), fetchModel(bucket, onProgress)]);
      return ort.InferenceSession.create(model, { executionProviders: ["wasm"] });
    })();
    sessions.set(bucket, pending);
    pending.catch(() => sessions.delete(bucket));
  }
  return pending;
}

/**
 * Sample a Maia move for the side to move. `legalUci` is the set of legal
 * moves in UCI; policy mass is renormalized over legal moves only.
 */
export async function maiaMove(
  pos: Chess,
  rating: number,
  legalUci: Set<string>,
  onProgress?: (fraction: number) => void,
): Promise<MaiaResult> {
  const bucket = bucketForRating(rating);
  const [ort, session] = await Promise.all([loadOrt(), sessionFor(bucket, onProgress)]);
  const input = new ort.Tensor("float32", encodePosition(pos), [1, 112, 8, 8]);
  const output = await session.run({ [session.inputNames[0]]: input });
  const policy = output[session.outputNames[0]].data as Float32Array;

  const flip = pos.turn === "black";
  const scored: { uci: string; logit: number }[] = [];
  for (let i = 0; i < POLICY_INDEX.length; i++) {
    const uci = flip ? mirrorUci(POLICY_INDEX[i]) : POLICY_INDEX[i];
    if (legalUci.has(uci)) scored.push({ uci, logit: policy[i] });
  }
  if (scored.length === 0) throw new Error("Maia produced no legal moves");
  const max = Math.max(...scored.map((s) => s.logit));
  const weights = scored.map((s) => Math.exp(s.logit - max));
  const total = weights.reduce((a, b) => a + b, 0);
  const candidates = scored
    .map((s, i) => ({ uci: s.uci, probability: weights[i] / total }))
    .sort((a, b) => b.probability - a.probability);

  let r = Math.random();
  let chosen = candidates[candidates.length - 1];
  for (const candidate of candidates) {
    r -= candidate.probability;
    if (r < 0) {
      chosen = candidate;
      break;
    }
  }
  return { uci: chosen.uci, candidates: candidates.slice(0, 3) };
}
