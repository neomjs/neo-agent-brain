# Neo Memory Core — Local Timeline & Search Explorer

Zero-build ES-module Neo.mjs application served read-only by `neo-memory-core ui` directly against `node_modules/neo.mjs/src/` (no bundler, no theme compilation, no extra runtime dependencies).

## Launch

```bash
npx -y neo-memory-core ui
```

Open the printed tokenized loopback URL (`http://127.0.0.1:<port>/?token=<token>`). On boot, `Neo.main.addon.AuthToken` caches the token in tab-scoped `sessionStorage` and strips `?token=` via `history.replaceState`, while the server mints an `HttpOnly; SameSite=Strict` loopback cookie carrying a separate per-start random secret for static module assets only and continues enforcing `Authorization: Bearer <token>` on every `/api/*` request (refusing the cookie value as a Bearer credential).

## Structure

- `index.html`, `neo-config.json`, `app.mjs` — zero-build Neo.mjs boot shell.
- `Viewport.mjs`, `ViewportController.mjs`, `ViewportStateProvider.mjs` — three-zone explorer shell, single-owner `Neo.state.Provider` filters/truncation counts (`hasMoreSessions` / `hasMoreTurns`), and `static delayable` + `AbortController` API loader with paginated Load More (`loadMoreSessions` / `loadMoreTurns` appending at `offset = store.getCount()`).
- `model/{Session,Turn}.mjs`, `store/{Sessions,Turns}.mjs` — Provider-bound `Neo.data.Model` / `Neo.data.Store` layer.
- `view/{SessionList,TurnList,TurnInspector}.mjs` — `Neo.list.Base` item renderers (`createItemContent`) and `[isDescriptor]`/`[mergeFrom]` turn detail inspector subscribing to the store's native `load` event.
- `util/Format.mjs` — shared UTC timestamp formatting helper.
- `src/main/addon/AuthToken.mjs` — main-thread addon for `?token=` URL stripping and session token retrieval.
- `resources/css/explorer.css`, `resources/theme-map.json` — self-contained external styles with CSS custom properties.
