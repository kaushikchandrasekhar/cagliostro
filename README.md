# Cagliostro

A personal chess opening repertoire trainer. You store your repertoire move
for each position; Cagliostro plays the other side with replies sampled from
real human games — weighted by game counts from the
[Lichess opening explorer](https://lichess.org/analysis) at your chosen
rating band — so you drill against the moves people actually play at your
level. When the position leaves the database, [Maia](https://www.maiachess.com/)
plays human-like moves in your browser. Toggleable Stockfish analysis
(eval bar, lines, arrows) is built in.

## Features

- **Your repertoires, per user.** Log in with Lichess (OAuth PKCE, no
  password handled here) and keep multiple independent repertoires — one
  per color, per opening, tournament prep versus experiments. Switch
  between them in the header; import/export and set-my-move apply to the
  selected one. Every position you reach shows your stored move, the
  engine best move, and its depth. Deviations are flagged immediately,
  with take-back or save-as-my-move.
- **Human-weighted opponent.** Replies are sampled proportional to game
  counts (blitz/rapid/classical, 2000+ by default), widening step by step —
  1800+, all ratings, masters — then Maia out of book. Every reply is
  labeled with its source tier and game count.
- **Maia out of book.** Rating setting 1100–2000, policy sampling, top-3
  candidates shown. Runs fully client-side (ONNX Runtime Web); the model
  downloads once and is cached in IndexedDB.
- **Stockfish analysis.** Lichess-style toggle: eval bar, 1–5 MultiPV
  lines in SAN, graded arrows, max-depth cap so it doesn't eat compute.
  Evaluations are cached server-side and served from Lichess cloud eval
  when available at depth 40+.
- **Training controls.** Play White, Black, or both sides; click/drag or
  type SAN/UCI (`s` skip, `r` repeat, `u <move>` set my move); start from
  any FEN; repeat-position reps with a counter; undo; copyable FEN.

Guests can train against the masters database and Maia; a repertoire needs
a Lichess login (the explorer's player database requires a token, which
your login provides — it stays server-side and is never sent to the
browser).

## Repertoire format

Import/export is a JSON object mapping the first four FEN fields
(board, turn, castling, en passant) to `[myMove, bestMove, depth]` in UCI:

```json
{
  "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq -": ["c2c4", "e2e4", 40]
}
```

See `examples/example-repertoire.json`. En-passant variants are matched
transparently: a key written with the ep square after a double push and
the same position written with `-` are treated as one position.

## Running locally

Requires Node 22+.

```sh
npm install
npm run fetch-assets   # Maia models, Stockfish, ONNX Runtime wasm
cp .env.example .env   # set SESSION_SECRET; BASE_URL=http://localhost:3000
npm run build
npm start              # http://localhost:3000
```

For development with hot reload, run the server and Vite side by side:

```sh
npm run dev:server     # API on :3000
npm run dev            # client on :5173, proxying /api and /auth
```

## Self-hosting with Docker

```sh
docker build -t cagliostro .
docker run -d -p 3000:3000 -v cagliostro-data:/data \
  -e BASE_URL=https://your-domain.example \
  -e SESSION_SECRET=$(openssl rand -hex 32) \
  cagliostro
```

`BASE_URL` must be the public URL users reach, because the Lichess OAuth
redirect is built from it. Put it behind your usual reverse proxy for TLS.
All state (users, sessions, repertoires, caches) lives in one SQLite file
on the `/data` volume — back that up and you've backed up everything.

## Deploy to Fly.io

A `fly.toml` is included, so deployment is one command after one-time
setup. You need a [Fly.io](https://fly.io) account and
[flyctl](https://fly.io/docs/flyctl/install/).

```sh
# One-time setup. The app name must be globally unique on Fly; if
# "cagliostro" is taken, pick another and update `app` in fly.toml.
fly apps create cagliostro
fly volumes create cagliostro_data --region sjc --size 1
fly secrets set SESSION_SECRET=$(openssl rand -hex 32) \
  BASE_URL=https://cagliostro.fly.dev

# Deploy (and every update after that):
fly deploy
```

Notes:

- `BASE_URL` must exactly match the public URL. The Lichess OAuth
  redirect URI is `BASE_URL + /auth/callback`; if they don't match, login
  fails. If you add a custom domain later, update the secret:
  `fly secrets set BASE_URL=https://your-domain.example`.
- The SQLite database lives on the `cagliostro_data` volume mounted at
  `/data`, so it survives deploys and machine restarts.
- `fly.toml` keeps one machine always running
  (`min_machines_running = 1`) so the first load is never a cold start.
  That costs a few dollars a month. Set it to `0` to scale to zero when
  idle for near-zero cost, at the price of a few seconds' wait on the
  first request after idle.

## Alternative: a small VPS (e.g. Hetzner) with Docker + Caddy

A €4–5/month Hetzner CX22 (or similar) runs this comfortably and gives you
a fixed IP and full control:

```sh
# On the VPS, with Docker installed:
git clone https://github.com/kaushikchandrasekhar/cagliostro.git
cd cagliostro
docker build -t cagliostro .
docker run -d --restart unless-stopped -p 127.0.0.1:3000:3000 \
  -v cagliostro-data:/data \
  -e BASE_URL=https://your-domain.example \
  -e SESSION_SECRET=$(openssl rand -hex 32) \
  cagliostro
```

Then point [Caddy](https://caddyserver.com/) at it for automatic HTTPS —
a two-line `Caddyfile`:

```
your-domain.example {
    reverse_proxy 127.0.0.1:3000
}
```

Same `BASE_URL` rule as Fly: it must match the public URL exactly, since
the Lichess OAuth redirect is `BASE_URL + /auth/callback`.

## Architecture

- **Client** (`src/client`): Vite + TypeScript, [Chessground](https://github.com/lichess-org/chessground)
  board and [Chessops](https://github.com/niklasf/chessops) chess logic
  (the same libraries Lichess uses). The full repertoire is fetched once
  and checked locally, so move entry and deviation checks are instant.
- **Server** (`src/server`): Node 22 + Fastify + SQLite (`node:sqlite`, no
  native dependencies). Handles Lichess OAuth (PKCE public client),
  per-user repertoires, a caching proxy for the Lichess explorer and
  cloud eval, and the shared evaluation cache.
- **Shared** (`src/shared`): repertoire lookup with en-passant-variant
  matching, weighted sampling, PKCE helpers — unit-tested in `tests/`.

Large assets are not committed to git: `scripts/fetch-assets.mjs` downloads
the Maia ONNX models and copies Stockfish/ONNX Runtime wasm from
`node_modules`. The Docker build runs it automatically.

Settings (Maia rating/takeover, engine lines/depth, cache toggle) are kept
in `localStorage` in v1.

## Credits and licenses

Cagliostro is licensed under the **GPL-3.0-or-later** (see `LICENSE`).

- [Chessground](https://github.com/lichess-org/chessground) and
  [Chessops](https://github.com/niklasf/chessops) — Lichess board and
  chess logic, GPL-3.0-or-later. Cburnett piece set via Chessground.
- [Maia](https://github.com/CSSLab/maia-chess) — CSSLab, University of
  Toronto. ONNX conversions of the Maia weights (GPL-3.0-or-later),
  fetched at setup time.
- [Stockfish](https://stockfishchess.org/) — GPL-3.0, via the npm
  `stockfish` package (lite single-thread WASM build).
- [ONNX Runtime Web](https://onnxruntime.ai/) — MIT.
- Opening data and cloud evaluations from [Lichess](https://lichess.org),
  used through its public APIs.
