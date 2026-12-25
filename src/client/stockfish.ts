/**
 * Stockfish analysis in a Web Worker (single path — no main-thread
 * fallback). Engine assets are served from /stockfish/ (copied from the
 * npm `stockfish` package by scripts/fetch-assets.mjs).
 */

export type EngineLine = {
  multipv: number;
  depth: number;
  cp: number | null; // centipawns, side-to-move relative
  mate: number | null; // mate in N, side-to-move relative
  pv: string[]; // UCI moves
};

export type EngineUpdate = {
  depth: number;
  lines: EngineLine[];
  done: boolean;
};

export class StockfishEngine {
  private worker: Worker | undefined;
  private ready: Promise<void> | undefined;
  private onUpdate: ((update: EngineUpdate) => void) | undefined;
  private lines = new Map<number, EngineLine>();
  private searching = false;

  private ensureWorker(): Promise<void> {
    if (!this.ready) {
      this.ready = new Promise((resolve, reject) => {
        const worker = new Worker("/stockfish/stockfish-19-lite-single.js");
        this.worker = worker;
        const timeout = setTimeout(
          () => reject(new Error("Stockfish worker handshake timed out")),
          30_000,
        );
        worker.onmessage = (event: MessageEvent) => {
          const text = typeof event.data === "string" ? event.data : "";
          for (const line of text.split("\n")) {
            if (line.trim() === "uciok") {
              clearTimeout(timeout);
              worker.onmessage = (e: MessageEvent) => this.handleMessage(e);
              resolve();
            }
          }
        };
        worker.onerror = (event) => {
          clearTimeout(timeout);
          reject(new Error(`Stockfish worker error: ${event.message || "unknown"}`));
        };
        worker.postMessage("uci");
      });
      this.ready.catch(() => {
        this.worker?.terminate();
        this.worker = undefined;
        this.ready = undefined;
      });
    }
    return this.ready;
  }

  private handleMessage(event: MessageEvent): void {
    const text = typeof event.data === "string" ? event.data : "";
    for (const raw of text.split("\n")) {
      const line = raw.trim();
      if (line.startsWith("info ") && line.includes(" pv ")) {
        const parsed = parseInfoLine(line);
        if (parsed) {
          this.lines.set(parsed.multipv, parsed);
          this.emit(false);
        }
      } else if (line.startsWith("bestmove")) {
        this.searching = false;
        this.emit(true);
      }
    }
  }

  private emit(done: boolean): void {
    if (!this.onUpdate) return;
    const lines = [...this.lines.values()].sort((a, b) => a.multipv - b.multipv);
    const depth = lines.length ? Math.min(...lines.map((l) => l.depth)) : 0;
    this.onUpdate({ depth, lines, done });
  }

  /**
   * Analyze a position. `maxDepth` null means search until stopped.
   * Restarts cleanly if a search is already running.
   */
  async analyze(
    fen: string,
    opts: { multiPv: number; maxDepth: number | null },
    onUpdate: (update: EngineUpdate) => void,
  ): Promise<void> {
    await this.ensureWorker();
    const worker = this.worker!;
    this.onUpdate = onUpdate;
    if (this.searching) worker.postMessage("stop");
    this.lines.clear();
    worker.postMessage(`setoption name MultiPV value ${opts.multiPv}`);
    worker.postMessage(`position fen ${fen}`);
    worker.postMessage(opts.maxDepth ? `go depth ${opts.maxDepth}` : "go infinite");
    this.searching = true;
  }

  stop(): void {
    if (this.worker && this.searching) this.worker.postMessage("stop");
    this.searching = false;
    this.onUpdate = undefined;
  }
}

export function parseInfoLine(line: string): EngineLine | undefined {
  const tokens = line.split(/\s+/);
  const get = (key: string): string | undefined => {
    const i = tokens.indexOf(key);
    return i >= 0 ? tokens[i + 1] : undefined;
  };
  const depth = Number(get("depth"));
  const multipv = Number(get("multipv") ?? 1);
  const pvIndex = tokens.indexOf("pv");
  if (!Number.isFinite(depth) || pvIndex < 0) return undefined;
  let cp: number | null = null;
  let mate: number | null = null;
  const scoreIndex = tokens.indexOf("score");
  if (scoreIndex >= 0) {
    const kind = tokens[scoreIndex + 1];
    const value = Number(tokens[scoreIndex + 2]);
    if (kind === "cp") cp = value;
    else if (kind === "mate") mate = value;
  }
  return { multipv, depth, cp, mate, pv: tokens.slice(pvIndex + 1) };
}
