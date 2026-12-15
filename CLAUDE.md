# getshootable.app: rules for anyone changing this site

This repo is the published copy of Shootable's website; Netlify serves the repo root as it is (no build step). The
working copy is `web/` in milanvrekic/shootable (see its CLAUDE.md and `web/README.md`). Changes made here by the
dashboard's Search fix workflow are carried back there by shootable's `search-fix-sync.yml`.

## Wording (from Shootable's own rules)
- Shootable's answers are exactly three: Prohibited / No prohibition found / Not confirmed. Never write "legal" in page
  copy (the only exception is the place name "Town of Legal" in Alberta). Never say a place is allowed or safe to shoot.
- When unsure, the app answers Not confirmed: never imply missing or stale data is clear.
- Never imply official status: Shootable is not a government app and isn't endorsed by one. Keep the official-source
  links and every credit line.
- Invented examples (downrange, lanes, alerts) stay labelled as examples and name no real places.
- Privacy: the site shows where shooting may be permitted, never where people go.
- Plain words, short sentences. No guarantees.
- `check/` is the page shared answers open; it is `noindex`. Don't change `check/engine.js` or `check/provinces.js`
  here: they are copies of the app's and are synced from shootable.
