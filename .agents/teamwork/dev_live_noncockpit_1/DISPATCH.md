## 2026-12-11T08:24:40Z
Sender: 3a7bdffd06c335f98c3af97a62684fb2 (parent)
Role: dev_live_noncockpit_1 (M4b & M2b non-FFI owner)
Ownership:
- research/live/** EXCLUDING research/live/cockpit/**, research/live/package.json, research/live/package-lock.json, research/live/node_modules/**
- scripts/**
- start.sh
- legacy_v0/**
- docs/prototypes/*.html
Targets:
- research/live/ (non-cockpit/non-assets) <= ~1,050L, terminal-assets/ <= ~310L, scripts/ <= 370L, start.sh <= 90L, legacy_v0/ <= 420L, docs/prototypes/ deleted.
- Clean multi-line formatting (no single-line / semicolon packing).
- Fix LIVE-1..LIVE-7 + legacy_v0/simulator.py bugs + add regression tests.
- Create unified research/live/cli.mjs replacing the 14 orphaned CLI scripts.
- Preserve 100% of verify-offline contracts, terminal-assets, single-line imports, acyclic graph, package*.json untouched.
