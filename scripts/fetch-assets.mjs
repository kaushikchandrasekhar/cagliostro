#!/usr/bin/env node
/**
 * Fetch large runtime assets that are not committed to git:
 *  - Maia ONNX models (one per rating bucket) into public/models/
 *  - Stockfish lite-single JS+WASM from the npm package into public/stockfish/
 *  - ONNX Runtime Web WASM into public/ort/
 * Run once after `npm install`, and in the Docker build.
 */
import { copyFile, mkdir, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const MAIA_BASE =
  process.env.MAIA_MODEL_BASE_URL ??
  "https://huggingface.co/cstr/maia-chess-onnx-opset15/resolve/main";
const BUCKETS = [1100, 1200, 1300, 1400, 1500, 1600, 1700, 1800, 1900];

async function exists(p) {
  try {
    return (await stat(p)).size > 0;
  } catch {
    return false;
  }
}

async function download(url, dest) {
  if (await exists(dest)) {
    console.log(`skip ${path.relative(root, dest)} (already present)`);
    return;
  }
  console.log(`fetch ${url}`);
  const res = await fetch(url, { redirect: "follow" });
  if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
  const buf = Buffer.from(await res.arrayBuffer());
  await writeFile(dest, buf);
  console.log(`  -> ${path.relative(root, dest)} (${(buf.length / 1e6).toFixed(1)} MB)`);
}

await mkdir(path.join(root, "public/models"), { recursive: true });
await mkdir(path.join(root, "public/stockfish"), { recursive: true });
await mkdir(path.join(root, "public/ort"), { recursive: true });

for (const bucket of BUCKETS) {
  await download(
    `${MAIA_BASE}/maia-${bucket}.onnx`,
    path.join(root, `public/models/maia-${bucket}.onnx`),
  );
}

for (const file of ["stockfish-19-lite-single.js", "stockfish-19-lite-single.wasm"]) {
  await copyFile(
    path.join(root, "node_modules/stockfish/bin", file),
    path.join(root, "public/stockfish", file),
  );
  console.log(`copy public/stockfish/${file}`);
}

for (const file of ["ort-wasm-simd-threaded.wasm", "ort-wasm-simd-threaded.mjs"]) {
  await copyFile(
    path.join(root, "node_modules/onnxruntime-web/dist", file),
    path.join(root, "public/ort", file),
  );
  console.log(`copy public/ort/${file}`);
}

console.log("Assets ready.");
