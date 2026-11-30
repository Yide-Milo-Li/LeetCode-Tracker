# Architecture

The repository baseline implements an offline-first, Bring-Your-Own-Data (BYOD) practice workbench. It provides shared TypeScript contracts, transactional SQLite storage (schema v12), a local Fastify loopback API, a multi-provider LLM assistant tier (Gemini, OpenAI, DeepSeek), a bilingual React web client, and Windows x64 / Apple Silicon macOS Tauri hosts with a private Node 26.13.0 runtime.

The interactive diagram predates the native shell and shows the shared application core; the current native boundary is described below. For an interactive SVG diagram with dark/light themes, search, pan/zoom, and guided views, see the [Interactive Architecture Diagram](diagrams/architecture.html).

## Visual topology

```mermaid
flowchart TD
    User["Desktop User (1024px+)"]
    Tauri["Tauri host: native authorization + private runtime"]
    JSONL["BYOD Problem Datasets (.jsonl)"]

    subgraph Host ["Local Host Workstation"]
        Web["React 19 Desktop SPA (apps/web)"]
        Server["Fastify API Loopback (apps/server)"]
        AsyncLock["AsyncLock Mutex Serializer"]
        Domain["Pure Domain Algorithms (packages/domain)"]
        DB[("SQLite Storage Engine v12 (packages/database)")]
        Backups[("Rolling Snapshots (profile backups directory)")]
        LLMAssistant["LLM Assistant Tier (apps/server/src/llm)"]
    end

    subgraph Providers ["Optional AI Providers"]
        Gemini["Google Gemini API"]
        OpenAI["OpenAI API"]
        DeepSeek["DeepSeek API"]
    end

    User --> Web
    JSONL --> Web
    Web -->|"Native mode: IPC"| Tauri
    Tauri -->|"Authenticated loopback HTTP"| Server
    Web -->|"Browser source mode: HTTP"| Server
    Server --> AsyncLock
    Server --> Domain
    Server --> LLMAssistant
    AsyncLock --> DB
    DB --> Backups
    LLMAssistant --> DB
    LLMAssistant -.->|"JSON mode / streaming"| Providers
    LLMAssistant -.->|"Deterministic local planning fallback"| Domain
```

## Component structure

The desktop installer bundles a stdio MCP server. Fastify and MCP reuse `packages/application` operations. The sidecar handles authorized writes to an open desktop profile and manages device sync through a folder or Google Drive. The native host verifies signed desktop updates. See [application boundaries](application-boundaries.md), [device sync](sync.md) and [desktop updates](desktop.md#14-app-updates).

- **`packages/contracts`**: Validated Zod schemas and normalization pipelines for JSON Lines parsing, preflight preview, import summaries, catalog filtering, manual practice records, progress snapshots, conflict evaluation, planning lifecycle, and dashboard analytics.
- **`packages/database`**: High-performance SQLite engine (`DatabaseSync`) managing schema migrations (supported v3–v10 to v12; v11 is a separate incompatible lineage), preflight validation, atomic multi-table writes, point-in-time backups via native Node SQLite backup, daily backup pruning, problem notes store, planning store, dashboard query layer, and offline restore.
- **`packages/domain`**: Pure algorithmic domain logic for deterministic quota calculation (largest remainder), review candidate selection, streak calculation, yearly heatmap matrix generation, and activity pagination.
- **`apps/server`**: Local Fastify API bound to `127.0.0.1`. Exposes `/api/v1` endpoints for catalog, imports, practice records, progress snapshots, recommendation planning, problem notes, read-only dashboard overview and activity stream, multi-provider LLM assistant, AI chat streaming with read tools and confirmable changes (`/api/v1/chat/*`, device-local `chat_threads`), Sign in with ChatGPT, write serialization mutex and static SPA hosting.
- **`apps/desktop`**: Rust host with Windows NSIS and Apple Silicon macOS `.app`/`.dmg` packaging. Owns native file destinations, parsed external URL launching (`ShellExecuteW` on Windows, `/usr/bin/open` on macOS), session secrets, the embedded leetcode.com practice webview (no IPC access; off-site links go to the system browser), bounded startup/health checks, and sidecar lifecycle ownership (Windows Job Object / macOS `ManagedChild` cleanup, Dock reopen, and `Cmd+Q` shutdown). See [desktop lifecycle and storage](desktop.md).
- **`apps/web`**: React/Vite desktop SPA with Today, Problems, Progress, Notes, Favorites and contextual workspaces. App owns the single `useDailyPlan` controller and a small React context for mutation invalidation, timezone and shared practice overlays. Hash navigation uses existing React state; visited workspaces retain drafts, filters and scroll. `PracticeEditor`, `Dialog`, `Field`, `Feedback` and `Pagination` are shared; catalog ingestion and progress ingestion have independent ownership. `useActionPopover` drives disclosure menus through the native Popover API (`popover="auto"`) with a manual fallback where the API is missing; the quick-note drawer reuses `Dialog` for focus containment and focus return. Large views are thin shells over focused modules: `components/settings/` (one section per Settings tab plus `useAiProviderSettings` and `useBundleRestore`) and `components/notes/` (list pane, editor panel, toolbar, timeline and `useNoteEditor` / `useNotesList`). `hooks/useAsyncResource` aborts superseded loads and keeps data across a failed reload; `hooks/usePreferences` owns preference state for the shell; `date-format.ts` caches `Intl.DateTimeFormat` instances. CSS variables define warm light/dark palettes, spacing and motion; `styles.css` imports the ordered partials in `src/styles/` (tokens and palettes first), and palette-derived tokens drive the heatmap ramp, select chevron, tooltip, scrim and difficulty badges. Statistics alone hosts full Recharts analysis. `chat/` and `ChatPanel` / `ChatLauncher` provide the docked AI chat; `PracticeWorkspace` hosts the embedded practice view with a resizable chat and note panel.

## Ingestion pipeline

1. **Input Submission**: User provides JSON Lines (`.jsonl`) via file selection or clipboard paste in `apps/web`.
2. **Preflight Inspection**: `POST /api/v1/imports/preview` parses lines, detects intra-batch duplicates and conflicts, matches against existing database records, identifies modified fields, and calculates exact insertion/update/unchanged counts without mutating the database.
3. **Atomic Commit**: `POST /api/v1/imports` accepts a valid `previewId`. Within a single SQLite transaction, problem records, tag associations, audit history, complete import results, and catalog revision are persisted together. Any failure triggers a complete rollback.
4. **Data Protection**: Pre-import snapshots and pre-migration backups are automatically created and retained according to policy (14 daily snapshots retained).

## Write and recovery ownership

The standalone server uses `await CatalogStore.open(db, { backupDir })`; `commitImport` and `importJsonl` also return promises. The synchronous constructor is available for unbacked test storage and rejects enabled backup configuration. Each store queues import writes, awaits its snapshot, and checks the preview revision again inside the transaction. The API replays committed IDs from SQLite before consulting the temporary preview cache.

The server and restore command hold the same per-database process lease. Restore stages a verified source and snapshots the existing destination through SQLite, including committed WAL pages. SQLite then restores the destination transactionally; the command retains a safety snapshot and attempts rollback on failure. Close other database tools as well: the lease coordinates this application, not arbitrary SQLite clients.

Practice creation normalizes and fingerprints the creation payload. A SQLite transaction checks the optional operation ID, inserts the practice and replay mapping, and increments the practice revision. Replaying the same ID/payload returns the saved row; mismatched content returns 409. Without an ID, legacy callers retain independent-create semantics. Client retry intents persist in session storage, but SQLite provides the authoritative duplicate guard. PATCH/DELETE can reject stale expected record revisions. Acknowledged records update only their own completion evidence using the shared domain ordering rule before background reconciliation; failed refresh never undoes a saved write.

The workbench invalidates pending file reads and preview responses on input changes. Only the current preview is eligible for commit, and inputs are frozen while committing. Catalog request failures have visible errors and retry controls; superseded filter responses cannot overwrite current results.

## Device sync

`apps/server/src/sync/` implements personal device sync on top of Snapshot Bundle v5 (see [device sync](sync.md)). `DeviceSyncService` owns configuration, remote listing, publish and preview-then-receive. Adapters move named blobs through `FolderBlobStore` or `GoogleDriveBlobStore`. Graph rules live in `packages/domain/src/device-sync.ts`. Content hashing, snapshot encoding and the device-local `sync_*` settings live in `packages/database/src/device-sync.ts`. Sync configuration and OAuth tokens stay on the device. The sync lock serializes transfers and configuration. Publish captures a snapshot and advances its base under the profile write lock, releasing that lock during transfer. Receive goes through `importSnapshotBundle` for the safety backup, replacement and post-restore refresh.

## Topic analysis and adaptive projections

The planning store builds a request-local indexed evidence context. Insights use fixed review states; adaptive states remain separate and never overwrite the fixed cache. Generation, replacement and overrides share the candidate builder, constrain model reordering locally and persist minimal explanation facts. Read-only insights do not write revisions or call providers. Phase 39 uses one fixed-slot allocator, optional outcome-v2 replay, bounded per-profile caches and local bilingual content; semantic selection remains advisory. See [local recommendation contracts](local-recommendations.md) for policy, usage/privacy and Bundle v5 boundaries. See [topic practice insights](topic-practice-insights.md) for thresholds and compatibility.

## Multi-provider AI boundary

The server's `llm/assistant.ts` dispatches to isolated Gemini (`models/gemini-4-hydrogen`), OpenAI (`gpt-6-luna`, `gpt-6.1-terra` with an API key, or the account's model list through Sign in with ChatGPT and the Responses API), and DeepSeek (`deepseek-flash`) adapters, mapping per-model reasoning effort controls to each vendor's upstream parameter (`thinkingConfig.thinkingLevel`, `reasoning_effort`, and `thinking.type`). Startup and settings writes share configuration resolution. Planning results carry provider provenance; progress import failures preserve typed HTTP errors. Gemini module paths remain compatibility exports. See [AI provider configuration](llm-providers.md) for credentials, model limits, reset behavior and fallback boundaries.
