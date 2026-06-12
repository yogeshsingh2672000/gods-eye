# God's Eye — People/Identity OSINT Engine (POC)

An automated, **legal** OSINT (open-source intelligence) engine. Give it a *selector*
— an email, username, phone, domain, or name — and it fans out across **publicly
available** sources, correlates findings into an entity graph, reasons over them with
an LLM (AWS Bedrock), and **streams its investigation live to the console**.

> **What it is not.** No tapping cameras/phones/CCTV, no facial-recognition databases,
> no breach-credential reuse, no stalkerware, no private-system access. "Public data"
> is still regulated personal data — compliance is built in as real features (see
> [Compliance](#compliance), not an afterthought.

**Stack:** Node 20+ · TypeScript (strict) · SQLite (`better-sqlite3`, abstracted behind
a swappable `Db` port so Postgres drops in later) · AWS Bedrock (Claude) · Fastify.

**Design principle — fail fast, no fallbacks.** Misconfiguration throws a clear error
rather than silently degrading. Agentic mode requires real Bedrock access; if it is
missing, the run errors — it never fabricates a substitute dossier.

---

## Two collection modes (composed)

1. **Deterministic cascade** (no LLM). Sources declare the observation *types* they
   `watch` and `produce`. The orchestrator routes every new observation to every source
   that watches its type, so findings cascade automatically
   (`email → domain → crt.sh → subdomains …`) up to a bounded depth. Fast, cheap,
   predictable, exhaustive.
2. **Agentic planner** (AWS Bedrock). The LLM sits *above* the engine; its tools are
   high-level actions (`run_source`, `pivot`, `list_findings`, `finish`). It decides
   strategic pivots, interprets results, and authors the narrative dossier — **streaming
   its reasoning token-by-token to the console**.

The hybrid runs the cheap deterministic cascade first for breadth, then hands findings to
the LLM for targeted pivots and the report. Each layer is independently testable.

---

## Quickstart

```bash
npm install
cp .env.example .env          # then edit as needed
npm run migrate               # create the SQLite schema (idempotent)

# Deterministic investigation (no AWS needed):
npm run investigate -- --username octocat --purpose "demo"

# Agentic investigation (requires AWS Bedrock — see below):
npm run investigate -- --email someone@example.com --purpose "due diligence" --agentic
```

Dossiers are written to `data/dossiers/<id>.md` and `.json`. Structured logs go to
**stderr**; the live investigation stream goes to **stdout**.

### CLI

```
npm run investigate -- <selector> --purpose "<why>" [options]

Selector (exactly one):  --email | --username | --phone | --domain | --name
Required:                --purpose "<text>"     (compliance gate — fails fast if missing)
Options:
  --operator <id>     Operator id (default: OS user)
  --profile <p>       passive | active          (default: from config)
  --mode <m>          deterministic | agentic   (default: deterministic)
  --agentic           Shortcut for --mode agentic
  --max-depth <n>     Cascade depth bound
  --skip-correlation  Skip the Phase-3 correlation pass
  --out <dir>         Where to write dossier files
  --json              Print dossier JSON at the end
```

---

## Image forensics (lawful image-as-input)

Analyzes an image you **lawfully hold** — extracts EXIF/GPS metadata, scene
geolocation, and visible **text** (OCR via Claude multimodal), and surfaces lawful
leads (a username on a screen, an email on a sign, the GPS where a photo was
taken) for you to investigate with the main engine.

```bash
npm run image -- --image ./photo.jpg --purpose "case 2026-114 scene geolocation"
npm run image -- --image ./photo.jpg --purpose "..." --no-vision   # EXIF only, offline
```

> **It does NOT perform facial recognition and does NOT identify people.** Matching
> an unknown face against the open web (the Clearview model) is illegal under EU AI
> Act Art. 5 / BIPA and is out of scope — for governments too. This module extracts
> intelligence from an image's *content and metadata*, not from anyone's face.

## HTTP API (Phase 5)

```bash
API_KEYS=dev-local-key npm run serve
```

The server refuses to start without `API_KEYS` (fail fast). All endpoints except
`/health` require `Authorization: Bearer <key>` (SSE also accepts `?token=<key>`).

| Method | Path | Purpose |
|---|---|---|
| `POST` | `/investigations` | Enqueue a run → `{ id, status, stream }` |
| `GET`  | `/investigations/:id` | Status + full dossier |
| `GET`  | `/investigations/:id/stream` | **SSE** — the same events the console prints |
| `GET`  | `/investigations` | Recent investigations |
| `GET`  | `/health` | Liveness |

```bash
ID=$(curl -s -X POST localhost:8787/investigations \
  -H "Authorization: Bearer dev-local-key" -H "Content-Type: application/json" \
  -d '{"selectorType":"username","selector":"octocat","purpose":"demo"}' | jq -r .id)

curl -N -H "Authorization: Bearer dev-local-key" localhost:8787/investigations/$ID/stream
curl    -H "Authorization: Bearer dev-local-key" localhost:8787/investigations/$ID | jq .status
```

Runs execute on a **durable, SQLite-backed worker** (the pg-boss equivalent for the POC):
state lives in the DB, so an investigation survives a process restart — on boot the worker
requeues any job left running by a crash. Concurrent investigations don't interfere
(every event and row is keyed by `investigationId`).

---

## AWS Bedrock setup (agentic mode)

Agentic mode uses the Bedrock **Converse API** with tool use + streaming. It fails fast
with an actionable error if anything is missing — there is **no fallback**.

1. **Credentials** via the standard AWS chain (env vars, shared profile, SSO, or role)
   and `AWS_REGION`.
2. **Model access** enabled for the model in the Bedrock console.
3. **Model id** must be a region-prefixed **inference-profile id** — a bare model id
   throws `ValidationException`:
   ```
   BEDROCK_MODEL_ID=us.anthropic.claude-haiku-4-5-20251001-v1:0   # default
   # one-line swap to Sonnet:
   # BEDROCK_MODEL_ID=us.anthropic.claude-sonnet-4-5-20250929-v1:0
   ```
4. **IAM:** `bedrock:InvokeModel` + `bedrock:InvokeModelWithResponseStream` on **both**
   the `inference-profile/*` and underlying `foundation-model/*` ARNs.

**Prompt caching** (`BEDROCK_PROMPT_CACHING=true`) caches the system prompt + tool schemas
(re-sent every turn) at ~0.1× input cost. Per-run token + USD cost is logged. Haiku 4.5 is
~$1/MTok in, $5/MTok out — a few thousand investigations is single-digit dollars.

---

## Sources (POC set)

All free/native or cheap, all legally clean except where noted (🟡 = legal-but-conditional).

| Source | Selector → output | Flag | Profile |
|---|---|---|---|
| **gravatar** | email → avatar, profile, linked accounts | 🟢 | passive |
| **email-mx** | email → domain, deliverability (DNS MX) | 🟢 | passive |
| **email-derive** | email → candidate username/name (weak, ⚑review) | 🟢 | passive |
| **libphonenumber** | phone → validity, region, line type (offline) | 🟢 | passive |
| **crtsh** | domain → subdomains, cert hints (CT logs) | 🟢 | passive |
| **whois-dns** | domain → DNS records, IPs, RDAP registrant | 🟢 | passive |
| **github** | username/email → profile, org, commit emails | 🟢 | passive |
| **whatsmyname** | username → presence across 700+ sites | 🟡 | passive |
| **web-probe** | domain → homepage title/server | 🟢 | **active** |
| **hibp** | email → breach exposure (key-gated) | 🟢 | passive |
| **numverify** | phone → carrier/line (key-gated) | 🟢 | passive |

Username enumeration is exact-match and prone to false positives — every hit is
low-confidence and flagged for **manual review**. Key-gated sources (`hibp`, `numverify`)
are only loaded when `ENABLE_HIBP` / `ENABLE_NUMVERIFY` are set; enabling one without its
key fails fast at startup.

Adding a source is one file implementing the `OsintSource` interface, registered in
`src/sources/registry.ts`.

---

## Compliance

Compliance is code, not a policy PDF:

- **Purpose binding** — every run requires a stated `--purpose`; missing it fails fast.
- **Policy registry** — per-source `allowed` gate; a **prohibited blocklist**
  (stalkerware, credential dumps, untargeted face-scraping) is a hard load-time failure;
  a special-category/biometric gate requires explicit justification.
- **robots.txt** — fetched, cached, and enforced on scrape-type requests; override only
  via explicit, logged config.
- **Rate limiting** — per-source token-bucket; `Retry-After`-aware backoff with jitter;
  capped retries; **no silent drops**; per-source circuit breaker.
- **Scan profiles** — `passive` (target never contacted) vs `active`; passive skips
  `active`-flagged sources entirely.
- **Audit log** — immutable record of operator, subject, purpose, sources, timestamps.
- **Retention** — `npm run purge` enforces the TTL; `npm run purge -- --erase <selector>`
  handles a data-subject erasure request.

> Public availability is **not** a GDPR exemption, and "not a CFAA crime" ≠ "legal"
> (*hiQ v. LinkedIn* still lost on breach-of-contract). Validate lawful basis per target
> and per source, and get legal review before production use.

---

## Configuration

All config is `zod`-validated and **fails fast** on missing/invalid required values.
See [`.env.example`](.env.example) for the full annotated list. Highlights:

| Var | Default | Meaning |
|---|---|---|
| `DATABASE_URL` | `./data/godseye.db` | SQLite file |
| `MAX_DEPTH` | `3` | Cascade depth bound |
| `SCAN_PROFILE` | `passive` | Default profile |
| `BEDROCK_MODEL_ID` | `us.anthropic.claude-haiku-4-5-…` | Inference-profile id |
| `BEDROCK_MAX_STEPS` | `12` | Agent step cap (guardrail) |
| `API_KEYS` | — | Comma-separated bearer keys (required to serve) |
| `RETENTION_DAYS` | `90` | Purge window |

---

## Project layout

```
src/
  config/      env.ts (zod) · policy.ts (compliance registry)
  core/        types · eventbus · logger · console (presenter) · fetcher
               ratelimit · cache · robots · circuit · resolver · orchestrator
  db/          port.ts (Db interface) · sqlite.ts (adapter) · migrations/ · migrate.ts
  sources/     registry.ts · one file per OsintSource
  reasoning/   bedrock.ts (Converse loop) · tools.ts · dossier.ts · cost.ts
  correlation/ engine.ts · rules/*.yaml   (rules are data, not code)
  compliance/  audit.ts · retention.ts · purge.ts
  server/      app.ts (Fastify) · hub.ts (SSE) · queue.ts (durable worker) · auth.ts
  engine.ts    runInvestigation() — composes all phases
  cli.ts
test/          units + integration (node:test)
```

---

## Testing & quality

```bash
npm run typecheck   # tsc --noEmit, strict
npm run lint        # eslint
npm test            # node:test — cascade, dedup, isolation, profiles, policy,
                    # caching, rate-limit, graph CTE, correlation, retention
```

The test suite encodes the plan's success scenarios so "requirement met / not met" is
runnable. Phases 0–5 are implemented; Phase 6 (frontend) is intentionally deferred — the
event-bus + SSE seam means the UI is additive, with no engine rewrite.
