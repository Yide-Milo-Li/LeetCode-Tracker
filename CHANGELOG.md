# Changelog

## [Unreleased]

## [1.7.0]

- Answer simple tracker queries locally and send less context for hints.

- Switch Gemini from `models/gemini-4-hydrogen` to `models/gemini-4-helium`. Existing Hydrogen settings automatically use Helium.

- Read long AI answers from the start: the chat follows a streaming answer until its question reaches the top, then holds, with a button back to the newest text.
- Add chat commands behind `/` (next hint, worked example, complexity, recall quiz, practice review, similar problems, copy or clear the conversation) and follow-up buttons after an answer about a problem.
- Edit the last typed question and ask it again, copy a question or a whole conversation as Markdown, and search a long chat History.
- Colour code in answers for common interview languages, keep code lines unwrapped, and name the model or local lookup behind each answer.

## [1.6.0]

- Add an AI chat with one conversation per problem, graded hints, attempt reviews, tracker lookups, and practice, note, favorite and goal-list changes that are confirmed or applied automatically and can be undone. Choose the provider and model per conversation.
- Open `leetcode.com` problems in an embedded practice view in the desktop app, with a resizable chat and note panel that follows navigation inside LeetCode.
- Add Sign in with ChatGPT for the OpenAI provider, with device-local sign-in state and account model lists. Restrict Gemini to `models/gemini-4-hydrogen`.
- Store AI chat conversations in the profile database, so local backups include them. Existing browser-stored conversations move on first start. Migration files and device sync still leave conversations out. Undo of an AI change survives a restart.
- Keep section replacements reviewable under automatic saving, undo AI-created practice records all at once, report automatic saves to device sync and bound each answer's lookups.
- Close finished sign-in popups and reload the problem signed in. Open off-site links in the browser, recognize contest problems and load macOS bot checks inside the page. Reopening a problem no longer leaves the toolbar stuck.
- Open problems on leetcode.cn and other LeetCode sites in the system browser; the embedded view supports leetcode.com only.

See the [1.6.0 release notes](docs/releases/1.6.0.md).

## [1.5.1]

- Bring the catalog, Favorites and Goal lists together in Problems. Search, sort and page through large collections, and keep selections while switching pages or filters.
- Sort Notes by last solved or last note update in either direction, and group problems by goal list or favorite folder. The redesigned editor adds Markdown toolbar actions, keyboard shortcuts, and undo and redo.
- Offer optional practice details for goal-only completions. Reuse an imported Accepted submission when it already completes the same problem in today's strategy.
- Load Today with less JavaScript, cancel stale catalog and note searches, and reuse statistics between visits. Group routine edits into background SQLite backups while keeping a recovery snapshot before bulk imports.

See the [1.5.1 release notes](docs/releases/1.5.1.md).

## [1.5.0] - 2026-11-20

- Added ordered goal lists and a Favorites library. Select problems across catalog pages, organize stars in folders, and append selections to multiple goal lists.
- Reworked Today around daily plan progress, the active goal list, and seven days of activity. Checking a shared task records practice once. Later corrections update linked checkmarks according to the remaining evidence.
- Added MCP tools for favorites and goal-list membership. Improved the loading of goal lists, Today activity, and background sync so local edits can continue during an upload.
- Added an explicit review cap and moved review spacing to the learner-wide Practice & notes settings.

See the [1.5.0 release notes](docs/releases/1.5.0.md).

## [1.4.1] - 2026-11-18

- Keep the selected macOS Dock icon after the first quit and restore the shipped icon when returning to the default light palette.
- Run automatic device sync on a quota-aware schedule. Improve sync folder selection and feedback in Settings.
- Resolve relative time labels in LeetCode progress imports against the capture time and timezone.

See the [1.4.1 release notes and upgrade instructions](docs/releases/1.4.1.md).

## [1.4.0] - 2026-11-18

- Sync profiles between devices through a folder or Google Drive. Receive previews, safety backups, per-device acknowledgements and fork resolution protect edits when switching computers. Official candidate installers include the Google OAuth client. Direct Drive sync supports resumable uploads and can fetch consecutive small changes in one check.
- Add the bundled and standalone `leetcode-tracker-mcp` server for catalog setup, plans, practice history, notes, progress and exports. AI clients can forward writes to the running desktop app with the user's permission. Revision checks, operation IDs and note hashes protect edits and retries. The optional LCT skill provides practice and note-taking shortcuts.
- Group Settings by task and expose client setup, write permissions and recent AI client activity in the desktop app.
- Add signed in-app updates for Windows x64 and Apple Silicon macOS. Tagged builds verify package signatures and stage installers, an update manifest and checksums in a draft release.
- Reduce dashboard and planning work, compact MCP replies and use source-line references in AI-assisted progress import. A truncated response asks the user to submit fewer rows.
- Accept migration bundles containing a Today plan emptied by removing its final item. SQLite schema v12 and Snapshot Bundle v5 carry forward from 1.3.1.

See the [1.4.0 release notes and upgrade instructions](docs/releases/1.4.0.md).

## [1.3.1] - 2026-11-17

- Name the configured AI provider in the Progress import hint instead of always naming Gemini, and show review spacing strategies by plain name with a one-line description instead of internal version ids.
- Make the yearly heatmap, select chevrons, tooltips, scrims, and Notes difficulty badges follow the active palette, and define two previously undefined CSS tokens.
- Open the Today Note menu and quick-copy dropdowns as native popovers (with a fallback where the Popover API is missing), and render the quick-note drawer through the shared dialog for focus containment and focus return.
- Restructure the web client into smaller Settings and Notes modules, ordered stylesheet partials, and shared async-loading, preference, and date-formatting hooks with no data or API changes.
- Keep the palette-tinted app icon after quitting: Windows repoints Start menu, Desktop and pinned shortcuts to a generated multi-size `.ico`, and macOS sets the `.app` bundle's custom icon; the default light palette restores the shipped icon.
- See [release notes](docs/releases/1.3.1.md) for download, upgrade, and verification details.

## [1.3.0] - 2026-11-16

- Add guided three-step first-run setup (`Timezone` → `Problems` → `Study rhythm`) with weekday preset and quick language/theme selection, and reorganize Settings into four tabs (`General`, `Appearance`, `AI assistant`, `Data`).
- Upgrade storage to SQLite schema v12 and portable Snapshot Bundle v5 (`phase39-v1`), adding local semantic recommendation selection, opt-in `outcome-v2` review progression, personal duration calibration, daily time budgets, optional swap/removal feedback reasons, and bounded `diagnostics/llm-usage.jsonl` token accounting.
- Add local Notes format-on-save (with one-click undo) and guarded AI note formatting for whole notes or selections, alongside bilingual Today/Notes UX refinements.
- Reorganize Progress Statistics around outcome KPIs, topics worth attention, and a searchable, recency-ordered Topic Insights table with expandable 30-day evidence.
- Tint native window/taskbar icons (Windows DPI-aware `HICON`) and Dock icons (macOS) with the active theme palette; align Windows and macOS migration bundle previews, icon validation, keyboard shortcut help, and source-mode launcher flags.
- Support `gpt-6-luna`, `gpt-6.1-terra`, `gemini-3.8-flash`, `gemini-4-hydrogen`, and `deepseek-flash` with per-model reasoning effort controls and reserved reasoning token budgets.
- See [release notes](docs/releases/1.3.0.md) for download, upgrade, and verification details.

## [1.2.0] - 2026-09-22

- Add a built-in single-problem practice timer: start/stop from Today rows or Problems, one active timer persisted across reloads, stop keeps whole minutes (rounded up, minimum 1) pending for the next record. Clicking the completion circle stops the same-problem timer and pre-fills the enrich dialog; manual editors pre-fill pending minutes and offer stop-and-fill while running.
- Make Today problem titles link directly to the original problem and remove the redundant open-icon button, leaving six row actions.
- See [release notes](docs/releases/1.2.0.md) for details.

## [1.1.2] - 2026-09-22

- Add dual-workflow Note dropdown menu to Today problem cards ("Go to workspace" / "Quick view past notes").
- Fix QuickCopyButtons dropdown clipping inside QuickNoteDrawer by adding configurable alignment and right-direction expansion.
- Fix NotesWorkspace note-switching deadlock when navigating from the quick note drawer.
- Center changed fields tags in prompt override modals and align Today problem card rows vertically.
- See [release notes](docs/releases/1.1.2.md) for details.

## [1.1.1] - 2026-09-22

- Fix warning and feedback alert icon vertical misalignment by explicitly setting feedback line-height and resetting child list and paragraph margins.
- Clean up Today plan notice rendering to display single notices directly without unnecessary bullet points or list indentation.
- See [release notes](docs/releases/1.1.1.md) for details.

## [1.1.0] - 2026-09-20

- Refresh Today, catalog, Statistics, and Notes desktop layouts; add Notes formatting, split preview, focus mode, and save/discard/cancel switching protection.
- Add local Add one, confirmed plan-item removal, integer review quotas, equivalent-edit preservation, and difficulty-count short-circuit filling.
- Add outcome-aware knowledge profiles and adaptive topic planning with constraint repairs.
- Upgrade SQLite to schema v10 and export Snapshot Bundle v3 with backward-compatible imports.
- Add internal Apple Silicon macOS packaging and native migration CI alongside Windows x64.
- Synchronize current documentation and regenerate eight README screenshots with fictional synthetic data.
- Fix duplicate Notes style property and bilingual loading/filter labels found during release verification.
- See [release notes](docs/releases/1.1.0.md) for upgrade guidance and verification limits.

## [1.0.1] - 2026-09-14

- Fix Windows desktop startup when Tauri supplies canonical `\\?\` resource paths. The host safely simplifies the private Node executable and entrypoint paths without changing resource selection or searching PATH.
- Add a Rust integration regression using the actual private Node runtime, bundled backend, Windows Job ownership, and a canonical installation path containing spaces and Chinese characters. It checks readiness, authenticated health, and graceful shutdown.

## [1.0.0] - 2026-09-14

### Added
- Windows x64 Tauri application and per-user NSIS installer with private Node.js 24.15.0, shared React UI, Fastify API, and SQLite v9.
- Native save dialogs for Markdown, CSV, ZIP, and snapshot exports; recoverable startup UI and sidecar liveness monitoring.
- Default isolated bundled-server tests and Windows CI for the private runtime, Rust checks, and unsigned installer artifacts.
- Synthetic catalog generation for promotional assets without a private backup dependency.

### Fixed
- Upgrade `@fastify/static` from 8.x to 10.1.3 in both manifests, eliminating the reported dependency advisories; verify encoded-path guard bypass and static-serving compatibility with regression tests.
- Keep planning replay/review tests within a future writable date instead of failing when fixed September 2026 dates become historical.
- External URL handling now validates parsed HTTPS hosts and uses the Windows URL handler without a shell.
- All Settings/Notes export actions use the authenticated native bridge. The renderer cannot supply a destination path; failed downloads preserve existing files.
- Normal close waits for sidecar shutdown before the deadline; startup validates the versioned nonce handshake and drains output pipes.
- Snapshot imports ignore incoming API keys and preserve local keys, including unset credentials.

### Verification and limitations
- Local automated checks: 312 JavaScript/Web/sidecar tests and 6 Rust tests, plus typecheck, documentation, formatting, clippy, and installer build.
- The installer is unsigned. Full SQLite migration/custom data selection, clean-machine install/upgrade/downgrade, native-dialog interaction, full WebView2 acceptance, and performance targets remain pending.
- See [Release 1.0 notes](docs/releases/1.0.0.md). Historical sections below describe earlier development snapshots, not previously published GitHub releases.


All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

---

## [0.1.0] - 2026-09-13

### Initial open-source development snapshot

#### Added
- **10 Curated Desktop Theme Palettes & High Contrast (Phase 18)**:
  - Added 10 developer-tuned theme palettes: Default Slate, Zinc, Neutral, Stone, Obsidian Dark, GitHub Dark, Tokyo Night, Nord, Catppuccin Macchiato, and Solarized Dark.
  - Implemented an explicit High Contrast mode toggle that boosts border prominence, text readability, and active focus indicators.
  - Pure CSS variable theme tokens with instant `localStorage` persistence and automatic dark mode activation for dark-exclusive palettes.
- **Multi-Provider AI Abstraction (Phase 17)**:
  - Unified `LLMAssistant` supporting **Google Gemini** (`@google/genai`), **OpenAI** (native HTTP fetch), and **DeepSeek** (native HTTP fetch).
  - Zero third-party npm dependencies for OpenAI and DeepSeek, utilizing Node 24 native fetch.
  - Custom Base URL configuration for enterprise proxies, local gateways, and OpenAI-compatible relays.
  - Independent API key storage, model preferences, and runtime assistant hot-reloading on settings update without service restarts.
  - High-resilience deterministic local fallbacks executing in <0.2ms on network interruptions or quota exhaustion.
- **Topic Insights & Adaptive Review (Phase 16)**:
  - Evidence-based topic analytics with sample gating to prevent inaccurate generalizations on sparse data.
  - Independent opt-in strategy switches for Weak Topic Focus and Duration-Based Adaptive Review.
  - Unified recommendation candidate builder across plan generation, single/batch replacement, and temporary prompt overrides.
- **Problem Notes Workspace & Full Knowledge Base Export (Phase 14)**:
  - SQLite Schema v9 upgrade adding transactional `problem_notes` storage.
  - Master-detail Notes Workspace (keyboard shortcut `4`) with Markdown editing and problem practice timeline.
  - Quick-copy buttons for Obsidian Callouts (`[[wikilink]]`) and Notion rich cards in problem rows and plan drawers.
  - Full catalog knowledge export: complete Obsidian ZIP archive (4,000+ files) with Dataview index, Notion dual CSV tables, and snapshot bundle backup.
- **AI Configuration & Masked Key Management (Phase 13)**:
  - Dedicated AI provider settings panel with password-masked inputs, eye visibility toggle, and clipboard copy/paste shortcuts.
  - Connectivity probe (`POST /api/v1/settings/test-llm`) with real-time feedback.
- **Unified Practice Record Editor (Phase 12)**:
  - Consolidated record editing and timestamp/completion corrections into a single accessible interface.
  - In-session persistent draft recovery across modal dismissals and network retry failures.
- **Explicit Difficulty Quotas & Strict All-Review Mode (Phase 11)**:
  - Problem count inputs (Easy/Medium/Hard) summing exactly to daily total (1–50) with intelligent three-field auto-fill.
  - Strict All-Review mode forbidding new-problem backfill when review candidates are scarce, reporting explicit shortages.
- **Minimal Desktop UI & Time-Aware Encouragement (Phase 10)**:
  - Collapsible icon navigation rail (64px collapsed, 216px expanded) with hover/focus tooltips.
  - 240 curated bilingual encouragement quotes deterministically rotating across morning, afternoon, evening, and night time slots based on user timezone.
- **Power-User Keyboard Shortcuts & Polished Interactions (Phase 9)**:
  - Global shortcuts (`1`/`2`/`3`/`4` navigation, `/` catalog search focus, `n` manual practice logging, `?` shortcuts modal) with input, textarea, and IME composition guards.
  - Micro-interactions including checkmark SVG drawing and spring bounce animations, 100% daily goal celebration banner, and full `@media (prefers-reduced-motion: reduce)` accessibility.
  - Rich heatmap hover tooltips detailing problem counts, difficulty breakdown, and time spent, linked to review notes.
- **Continuous Integration & Frontend Code Splitting (Phases 7 & 8)**:
  - Decomposed domain, database storage delegates, and Fastify route modules.
  - Dynamic code-splitting with `React.lazy()` reducing main bundle size to 380 kB and eliminating chunk size warnings.
  - GitHub Actions CI workflow running on Node.js 24 (`ubuntu-latest`).
- **Desktop Refactor & Practice Reliability (Phase 6)**:
  - Three primary destinations: Today (default), Problems, and Progress.
  - Transactional SQLite storage with atomic practice operation replay idempotency, record revisions, and point-in-time rolling backups (14-day retention).
  - Nullable duration tracking and revision-safe record editing.
- **Bring-Your-Own-Data (BYOD) Ingestion (Phases 1-3)**:
  - High-throughput JSON Lines (`.jsonl`) bulk ingestion engine (>10,000 records/sec).
  - Preflight validation with change preview, intra-batch duplicate detection, and line error breakdown.
  - Permanent retirement and physical removal of historical crawling code to ensure zero copyright risks.
