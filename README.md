# getshootable.app landing page

Static page in the 10ten app-page style (same system as Huntable's and Fishable's `web/`): Khand over Public
Sans, bark/field neutrals, one brand colour. Crimson stays on the mark; buttons are the app's sage. Red means only
Prohibited and amber only Not confirmed, as in the app; hazards in the diagrams are drawn in sand and white.

- `index.html`: the whole page. `faq/index.html`: questions. `privacy/index.html` and `terms/index.html`: privacy policy and
  terms of use, linked from both footers (and the privacy section and sign-up form). They describe what the app actually
  sends (RevenueCat counts, Google Play, Cloudflare data, Esri imagery, the wind window's weather provider, Netlify form);
  update them when that changes, with the date at the top. Drafts until a BC lawyer has reviewed them.
- `img/app-*.webp`: real screens from the app (see below). `img/contours.svg`: BC TRIM contours (40 m), built with
  `pipeline/bc/draft_lib.py`. `img/map-merritt.svg`: the old hero's map, no longer used on the page.
- `fonts/`: copied from Huntable (OFL).
- The opening and the close show both stores' buttons (`data-store`, links with `referrer=utm_source=getshootable.app` and
  `ct=getshootable.app`); a phone keeps only its own. Every other button (`data-get`) goes to the close on a computer and
  straight to the phone's own store on a phone. The early-access form is gone: both
  stores are live.
- `index.html` loads two scripts from 10ten Command (command.10tenstudio.com): `embed.js` shows published Shootable status
  posts in a banner at the top, `siblings.js` the "More from 10ten Studio" strip above the footer. Both show nothing if the
  dashboard is down. Managed on the dashboard, not here.
- Never write "legal" in page copy (CLAUDE.md). Invented examples (downrange, lanes, alerts) are labelled as such and
  name no real places.
- `check/index.html`: the page a shared answer's link opens (`/check/#lat,lon,firearm`). It reads the spot from the
  fragment (never sent to the site), loads `check/engine.js` (a copy of `app/engine.js`: copy it again after every engine
  change; `scripts/web/test_check.py` checks) and the BC pack from the data bucket, and answers for today. `noindex`.
- `shootableapp` is the published copy: edit here only. Every merge to main that touches `web/` copies it there
  (`.github/workflows/site-sync.yml`, needs the `SHOOTABLEAPP_TOKEN` secret) and Netlify deploys it. Don't edit shootableapp by hand.
- Approve & publish on the 10ten Command dashboard (Growth → Suggested fixes) changes pages in `shootableapp` directly
  (its `.github/workflows/search-fix.yml`); `.github/workflows/search-fix-sync.yml` here opens a pull request that applies
  each such fix to `web/` too. Until it's merged, site-sync applies the fix again on top of each copy (and stops, pushing
  nothing, if it no longer applies).

## App screens

Phone screens are screenshots of the real app (`app/`, built with `python3 app/build.py release` on the `data-bc` pack and
the fire feed), at 390x844 and 2x, saved as `.webp` (2x) and `-1x.webp`, by `scripts/store/site_shots.py`. Map: the self-hosted topo (OpenStreetMap via
Protomaps, Copernicus DEM), credited in the footer.

| File | View | Firearm |
| --- | --- | --- |
| `app-merritt-rifle` | answer at -120.9028, 50.0525 (No prohibition found), sheet open; map at z11.2 on the pin, panned 330 px so the pin shows above the sheet | Rifle |
| `app-tricities-rifle` / `-shot` | -122.72, 49.27, z11.2, Areas on, 3D (browsing, 1.4x) | Rifle / Shotgun with shot |

Tri-Cities screens show the idle prompt in the peek (no spot checked). Capture with the topo map from the bucket; no
network for anything else.

The Alberta block of **What every answer checks** and the FAQ's "Does it cover Alberta?" take their numbers from the
Alberta pack's `build_report.json` (`layers.parks`, `layers.protected_areas`, `layers.plra`, `layers.pluz_firearm_restrictions`,
`frz_traced`, `wildlife_areas`, `coverage.verified` of `layers.jurisdictions`, `layers.reserves`) and its build date
("Alberta rules of"). Update them with each published Alberta pack.

When the pack changes: re-check the Merritt spot (Safety section) with the engine (it must still answer No prohibition found), recapture the
screens, and update the "BC rules of" dates and the numbers in **What every answer checks** (closed areas mapped and
checked, municipalities and electoral areas verified; counts from `pack.json`: `closed_areas` features, and
`jurisdictions` by `kind` and `coverage`). The FAQ's "Why does it say Not confirmed so often?" quotes the same numbers.
The "9 in 10" lines on both pages are the roads sample of `node scripts/launch_check.js <data dir> <ID>` (Prohibited plus
No prohibition found; Dec 21, 2026: BC 94.4%, Alberta 87.5%).

## Hero example card

The hero follows the 10ten family pattern (Huntable, Fishable, Campable): a question headline and a tappable example
answer card. Its cases live in the script at the bottom of `index.html` (spots: Crown land south of Merritt, Coquitlam,
a recreation site, a fire area restriction; firearms: rifle, shotgun with shot). Keep them in step with what the pack
answers: if Coquitlam's zone map is verified, its shot answer changes.
