# @zorma/dashboard

Admin-Oberfläche für eine AgentHelper-Instanz (React 19, Vite, HeroUI v3, Tailwind CSS v4, TanStack Query).

- API-Vertrag: [docs/dashboard-api.md](../../docs/dashboard-api.md)
- `pnpm --filter @zorma/dashboard dev`: Dev-Server auf http://localhost:5173. `/api` wird an `http://127.0.0.1:18080` weitergeleitet.
- `pnpm --filter @zorma/dashboard build`: baut nach `dist/`. Der AgentHelper-Server liefert das unter `/` aus, mit SPA-Fallback auf `index.html`.
- `pnpm --filter @zorma/dashboard typecheck`

Struktur: `src/api.ts` (Client und Typen), `src/ui.tsx` (Wrapper um HeroUI-Komponenten), `src/pages/*` (eine Datei pro Seite).
