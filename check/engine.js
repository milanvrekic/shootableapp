/* Shootable — "is this spot legal for this firearm, today?" verdict engine, one pack per province.
 * Pure functions; runs in the WebView and in Node (tests). Same shape as Huntable's engine.js.
 *
 * Trust rules built in (from the project context, section 3):
 *  1. Three states only: PROHIBITED · NO PROHIBITION FOUND ("clear") · NOT CONFIRMED. Never "legal".
 *     "clear" needs every required layer loaded, fresh and verified; anything less is NOT CONFIRMED.
 *  2. Every check carries its rule, instrument + section, layer and "data as of" date.
 *  3. Boundary uncertainty: the point is re-checked on a ring at the GPS accuracy; a ring point that is
 *     prohibited when the centre isn't turns the answer into NOT CONFIRMED.
 *  4. Missing, unloaded, stale or unresearched data is reported, never assumed clear.
 *  5. Conditions maps can't settle (dwelling setbacks, lot size without parcels) are NOT CONFIRMED.
 *  6. Each province is its own pack with its own projection (provinces.js); one province failing never touches another's answers.
 *
 * Data shapes are documented in docs/rule-schema.md and app/schema/*.schema.json.
 */
(function (root) {
  'use strict';

  const ENGINE_VERSION = 'sh-0.7 (2026-12-08)';
  const STATE = { prohibited: 'Prohibited', clear: 'No prohibition found', unconfirmed: 'Not confirmed' };
  const RING_POINTS = 8;
  const DEFAULT_MAX_AGE_DAYS = 30; // a pack older than this answers NOT CONFIRMED until it is updated

  // ---------- provinces and projections ----------
  // The province registry (provinces.js, generated from data/provinces/registry.json) names every province, its
  // projection and its authorities. A pack says which projection its coordinates are in; the numbers come from the
  // registry, so a new province needs no engine change. All on GRS80 (NAD83).
  const PROVS = root.ShootableProvinces || (typeof require === 'function' ? require('./provinces.js') : null);
  if (!PROVS) throw new Error('provinces.js must load before engine.js');
  const A = 6378137, F = 1 / 298.257222101, E2 = 2 * F - F * F, E = Math.sqrt(E2), D2R = Math.PI / 180;
  // Albers equal-area conic (BC Albers, Yukon Albers): Snyder (1987) 14-1..14-15. Same arithmetic as Huntable's.
  function albersConic(d) {
    const LAT0 = d.lat0 * D2R, LAT1 = d.lat1 * D2R, LAT2 = d.lat2 * D2R, LON0 = d.lon0 * D2R, FE = d.fe, FN = d.fn;
    const q = (p) => { const s = Math.sin(p); return (1 - E2) * (s / (1 - E2 * s * s) - (1 / (2 * E)) * Math.log((1 - E * s) / (1 + E * s))); };
    const m = (p) => Math.cos(p) / Math.sqrt(1 - E2 * Math.sin(p) ** 2);
    const m1 = m(LAT1), m2 = m(LAT2), q0 = q(LAT0), q1 = q(LAT1), q2 = q(LAT2);
    const N = (m1 * m1 - m2 * m2) / (q2 - q1), C = m1 * m1 + N * q1, RHO0 = A * Math.sqrt(C - N * q0) / N;
    return (lon, lat) => { const rho = A * Math.sqrt(C - N * q(lat * D2R)) / N, th = N * (lon * D2R - LON0); return [FE + rho * Math.sin(th), (RHO0 - rho * Math.cos(th)) + FN]; };
  }
  // Lambert conformal conic, two standard parallels (Ontario MNR Lambert, Quebec Lambert, NWT Lambert): Snyder 15-1..15-10.
  function lambertConic(d) {
    const LON0 = d.lon0 * D2R;
    const m = (p) => Math.cos(p) / Math.sqrt(1 - E2 * Math.sin(p) ** 2);
    const t = (p) => { const s = Math.sin(p); return Math.tan(Math.PI / 4 - p / 2) / Math.pow((1 - E * s) / (1 + E * s), E / 2); };
    const p1 = d.lat1 * D2R, p2 = d.lat2 * D2R;
    const n = p1 === p2 ? Math.sin(p1) : Math.log(m(p1) / m(p2)) / Math.log(t(p1) / t(p2));
    const Fc = m(p1) / (n * Math.pow(t(p1), n)), RHO0 = A * Fc * Math.pow(t(d.lat0 * D2R), n);
    return (lon, lat) => { const rho = A * Fc * Math.pow(t(lat * D2R), n), th = n * (lon * D2R - LON0); return [d.fe + rho * Math.sin(th), d.fn + RHO0 - rho * Math.cos(th)]; };
  }
  // Transverse Mercator (Alberta 10-TM, UTM zones): the Krüger series in the third flattening to n^6 (Karney 2011),
  // good to well under a millimetre 15° and more from the central meridian, so one zone can carry a wide province.
  function transverseMercator(d) {
    const n = F / (2 - F), n2 = n * n, n3 = n2 * n, n4 = n3 * n, n5 = n4 * n, n6 = n5 * n;
    const Ar = A / (1 + n) * (1 + n2 / 4 + n4 / 64 + n6 / 256);
    const al = [n / 2 - 2 * n2 / 3 + 5 * n3 / 16 + 41 * n4 / 180 - 127 * n5 / 288 + 7891 * n6 / 37800,
      13 * n2 / 48 - 3 * n3 / 5 + 557 * n4 / 1440 + 281 * n5 / 630 - 1983433 * n6 / 1935360,
      61 * n3 / 240 - 103 * n4 / 140 + 15061 * n5 / 26880 + 167603 * n6 / 181440,
      49561 * n4 / 161280 - 179 * n5 / 168 + 6601661 * n6 / 7257600,
      34729 * n5 / 80640 - 3418889 * n6 / 1995840,
      212378941 * n6 / 319334400];
    const fwd = (dl, p) => {
      const tau = Math.tan(p), sg = Math.sinh(E * Math.atanh(E * tau / Math.sqrt(1 + tau * tau)));
      const tp = tau * Math.sqrt(1 + sg * sg) - sg * Math.sqrt(1 + tau * tau);
      const xi0 = Math.atan2(tp, Math.cos(dl)), eta0 = Math.asinh(Math.sin(dl) / Math.sqrt(tp * tp + Math.cos(dl) ** 2));
      let xi = xi0, eta = eta0;
      for (let j = 1; j <= 6; j++) { xi += al[j - 1] * Math.sin(2 * j * xi0) * Math.cosh(2 * j * eta0); eta += al[j - 1] * Math.cos(2 * j * xi0) * Math.sinh(2 * j * eta0); }
      return [d.k0 * Ar * eta, d.k0 * Ar * xi];
    };
    const y0 = fwd(0, d.lat0 * D2R)[1], LON0 = d.lon0 * D2R;
    return (lon, lat) => { const [x, y] = fwd(lon * D2R - LON0, lat * D2R); return [d.fe + x, d.fn + y - y0]; };
  }
  const MAKE = { aea: albersConic, lcc: lambertConic, tmerc: transverseMercator };
  const PROJ = {}; // code → (lon, lat) → [x, y], made the first time a pack or the page asks for it
  function projFor(code) {
    if (PROJ[code]) return PROJ[code];
    const d = PROVS.projections[code];
    if (!d || !MAKE[d.type]) return null;
    return (PROJ[code] = MAKE[d.type](d));
  }

  // ---------- geometry (projected metres; rings and paths are delta-encoded flat arrays, as in Huntable) ----------
  function decodeRing(flat) {
    const out = new Array(flat.length / 2); let x = 0, y = 0;
    for (let i = 0, j = 0; i < flat.length; i += 2, j++) { x += flat[i]; y += flat[i + 1]; out[j] = [x, y]; }
    return out;
  }
  function encodeRing(pts) { const out = []; let px = 0, py = 0; for (const [x, y] of pts) { out.push(x - px, y - py); px = x; py = y; } return out; }
  function bboxOf(parts) {
    let a = Infinity, b = Infinity, c = -Infinity, d = -Infinity;
    for (const r of parts) for (const [x, y] of r) { if (x < a) a = x; if (y < b) b = y; if (x > c) c = x; if (y > d) d = y; }
    return [a, b, c, d];
  }
  function bboxOfFlat(flats) { // the same box as bboxOf(flats.map(decodeRing)), without building the points
    let a = Infinity, b = Infinity, c = -Infinity, d = -Infinity;
    for (const r of flats) { let x = 0, y = 0; for (let i = 0; i < r.length; i += 2) { x += r[i]; y += r[i + 1]; if (x < a) a = x; if (y < b) b = y; if (x > c) c = x; if (y > d) d = y; } }
    return [a, b, c, d];
  }
  function inRings(rings, x, y) { // even-odd over all rings (holes included)
    let n = 0; for (const r of rings) n += r.length;
    if (n > 256) return inRingsBanded(rings, x, y);
    let inside = false;
    for (const r of rings) for (let i = 0, j = r.length - 1; i < r.length; j = i++) {
      const [xi, yi] = r[i], [xj, yj] = r[j];
      if ((yi > y) !== (yj > y) && x < (xj - xi) * (y - yi) / (yj - yi) + xi) inside = !inside;
    }
    return inside;
  }
  // Big polygons (management units, regional districts): edges bucketed into horizontal bands once, so a point test
  // only crosses the edges in its band. Same even-odd result as the plain loop.
  const BANDS = new WeakMap();
  function inRingsBanded(rings, x, y) {
    let B = BANDS.get(rings);
    if (!B) {
      let y0 = Infinity, y1 = -Infinity, n = 0;
      for (const r of rings) for (const p of r) { if (p[1] < y0) y0 = p[1]; if (p[1] > y1) y1 = p[1]; n++; }
      const k = Math.max(1, Math.min(4096, Math.ceil(n / 8))), h = (y1 - y0) / k || 1, bands = Array.from({ length: k }, () => []);
      for (const r of rings) for (let i = 0, j = r.length - 1; i < r.length; j = i++) {
        const a = r[j], b = r[i], lo = Math.min(a[1], b[1]), hi = Math.max(a[1], b[1]);
        const s0 = Math.max(0, Math.floor((lo - y0) / h)), s1 = Math.min(k - 1, Math.floor((hi - y0) / h));
        for (let s = s0; s <= s1; s++) bands[s].push(a[0], a[1], b[0], b[1]);
      }
      B = { y0, y1, h, k, bands }; BANDS.set(rings, B);
    }
    if (y < B.y0 || y > B.y1) return false;
    const e = B.bands[Math.min(B.k - 1, Math.floor((y - B.y0) / B.h))];
    let inside = false;
    for (let i = 0; i < e.length; i += 4) {
      const xj = e[i], yj = e[i + 1], xi = e[i + 2], yi = e[i + 3];
      if ((yi > y) !== (yj > y) && x < (xj - xi) * (y - yi) / (yj - yi) + xi) inside = !inside;
    }
    return inside;
  }
  function segDist(x, y, ax, ay, bx, by) {
    const dx = bx - ax, dy = by - ay, l2 = dx * dx + dy * dy;
    const t = l2 ? Math.max(0, Math.min(1, ((x - ax) * dx + (y - ay) * dy) / l2)) : 0;
    return Math.hypot(x - ax - t * dx, y - ay - t * dy);
  }
  // Nearest distance to the outlines. A segment whose box is already at least `best` away on one axis can't be nearer,
  // so it is passed over before the exact (square-root) distance: the same minimum, a fraction of the work on long
  // outlines (a highway corridor of 40 000 points, a radio area).
  function distToParts(parts, x, y, closed) {
    let best = Infinity;
    for (const p of parts) {
      const n = p.length, last = closed ? n : n - 1;
      for (let i = 0; i < last; i++) {
        const a = p[i], b = p[(i + 1) % n], ax = a[0], ay = a[1], bx = b[0], by = b[1];
        if ((ax < bx ? ax : bx) - x >= best || x - (ax > bx ? ax : bx) >= best || (ay < by ? ay : by) - y >= best || y - (ay > by ? ay : by) >= best) continue;
        const d = segDist(x, y, ax, ay, bx, by); if (d < best) best = d;
      }
    }
    return best;
  }
  const inBox = (b, x, y, pad) => x >= b[0] - pad && x <= b[2] + pad && y >= b[1] - pad && y <= b[3] + pad;

  // ---------- spatial index: a uniform grid over feature bboxes, built lazily per features array ----------
  // Queries return feature indexes in the layer's original order, so every answer is identical to a full scan
  // (hit() keeps "first containing feature wins"). Features whose bbox covers too many cells sit in a short list
  // that every query checks (a regional district, a long closed-area polygon).
  // The cell is 4 km, or finer for layers of small things (downrange tiles: tens of thousands of buildings and parcels
  // in 20 km), about four times a typical feature, never under 500 m; the limits below keep the same areas.
  const GRID_CELL = 4000, GRID_MAX_CELLS = 400, INDEXES = new WeakMap();
  function cellFor(features) {
    const ext = [], step = Math.max(1, Math.floor(features.length / 256));
    for (let i = 0; i < features.length; i += step) { const b = features[i].bb; if (b && isFinite(b[0])) ext.push(Math.max(b[2] - b[0], b[3] - b[1])); }
    if (!ext.length) return GRID_CELL;
    ext.sort((a, b) => a - b);
    return Math.max(500, Math.min(GRID_CELL, Math.ceil(4 * ext[ext.length >> 1] / 500) * 500));
  }
  function indexOf(features) {
    let ix = INDEXES.get(features);
    if (ix) return ix;
    const cell = cellFor(features), maxCells = GRID_MAX_CELLS * (GRID_CELL / cell) ** 2;
    const cells = new Map(), big = [];
    for (let i = 0; i < features.length; i++) {
      const b = features[i].bb; if (!b || !isFinite(b[0])) continue;
      const x0 = Math.floor(b[0] / cell), x1 = Math.floor(b[2] / cell), y0 = Math.floor(b[1] / cell), y1 = Math.floor(b[3] / cell);
      if ((x1 - x0 + 1) * (y1 - y0 + 1) > maxCells) { big.push(i); continue; }
      for (let cx = x0; cx <= x1; cx++) for (let cy = y0; cy <= y1; cy++) { const k = cx * 65536 + cy; const a = cells.get(k); if (a) a.push(i); else cells.set(k, [i]); }
    }
    ix = { cells, big, cell, maxCells }; INDEXES.set(features, ix); return ix;
  }
  // Indexes of features whose bbox may meet the box [x0,y0,x1,y1], ascending (original order).
  const mergeSorted = (a, b) => { const out = new Array(a.length + b.length); let i = 0, j = 0, k = 0;
    while (i < a.length && j < b.length) out[k++] = a[i] < b[j] ? a[i++] : b[j++];
    while (i < a.length) out[k++] = a[i++]; while (j < b.length) out[k++] = b[j++]; return out; };
  function candidates(features, x0, y0, x1, y1) {
    if (features.length < 32) return null; // small layers: a plain scan is as fast
    const ix = indexOf(features);
    const C = ix.cell, cx0 = Math.floor(x0 / C), cx1 = Math.floor(x1 / C), cy0 = Math.floor(y0 / C), cy1 = Math.floor(y1 / C);
    if (cx0 === cx1 && cy0 === cy1) { const a = ix.cells.get(cx0 * 65536 + cy0); return a ? (ix.big.length ? mergeSorted(a, ix.big) : a) : ix.big; } // a point: cell lists are already ascending
    if ((cx1 - cx0 + 1) * (cy1 - cy0 + 1) > 4 * ix.maxCells) return null; // a huge query box: scan
    // a box: the cells' lists marked in one byte per feature, then read back in order (no set, no sort; a downrange fan
    // over dense building and parcel tiles meets tens of thousands of entries). Same indexes, ascending.
    const mark = ix.mark || (ix.mark = new Uint8Array(features.length));
    let lo = features.length, hi = -1, n = 0;
    const put = (i) => { if (!mark[i]) { mark[i] = 1; n++; if (i < lo) lo = i; if (i > hi) hi = i; } };
    for (const i of ix.big) put(i);
    for (let cx = cx0; cx <= cx1; cx++) for (let cy = cy0; cy <= cy1; cy++) { const a = ix.cells.get(cx * 65536 + cy); if (a) for (let k = 0; k < a.length; k++) put(a[k]); }
    const out = new Array(n);
    for (let i = lo, k = 0; i <= hi; i++) if (mark[i]) { mark[i] = 0; out[k++] = i; }
    return out;
  }
  // Indexes (ascending) of the features with the given ids: a rule naming features skips the rest of the layer.
  const ID_INDEX = new WeakMap(), ID_LISTS = new WeakMap();
  function byIds(features, ids) {
    let m = ID_INDEX.get(features);
    if (!m) { m = new Map(); features.forEach((f, i) => { const a = m.get(f.id); if (a) a.push(i); else m.set(f.id, [i]); }); ID_INDEX.set(features, m); }
    const key = Array.isArray(ids) ? ids : [ids];
    let c = ID_LISTS.get(features); if (!c) { c = new Map(); ID_LISTS.set(features, c); }
    const k = key.join('\u0001'); let out = c.get(k);
    if (!out) { out = []; for (const id of key) for (const i of m.get(id) || []) out.push(i); out.sort((a, b) => a - b); c.set(k, out); }
    return out;
  }
  // The same list, remembered on the rule's `where` (a rule names the same features every time; skips the key join).
  // Also the box around all of them (bb), so a rule whose features are nowhere near a point is passed over at once: most
  // rules name one town's or one area's features, and a spot is near very few of them.
  const WHERE_IDS = new WeakMap();
  function whereList(features, where) {
    const c = WHERE_IDS.get(where);
    if (c && c.features === features) return c;
    const out = byIds(features, where.features), bb = [Infinity, Infinity, -Infinity, -Infinity];
    for (const i of out) { const b = features[i].bb; if (b[0] < bb[0]) bb[0] = b[0]; if (b[1] < bb[1]) bb[1] = b[1]; if (b[2] > bb[2]) bb[2] = b[2]; if (b[3] > bb[3]) bb[3] = b[3]; }
    const e = { features, out, bb }; WHERE_IDS.set(where, e); return e;
  }
  const byWhere = (features, where) => whereList(features, where).out;
  // Iterate features near a box without allocating when the index isn't worth it.
  function* nearby(features, x0, y0, x1, y1) {
    const c = candidates(features, x0, y0, x1, y1);
    if (!c) { yield* features; return; }
    for (const i of c) yield features[i];
  }
  const containing = (features, x, y) => { for (const f of nearby(features, x, y, x, y)) if (f.closed && inBox(f.bb, x, y, 0) && inRings(f.parts, x, y)) return f; return null; };

  // ---------- data model ----------
  // packs: { provinces: {features:[{id:'BC'|'AB', rings:[lon/lat rings, not encoded]}]}, BC: pack, AB: pack,
  //         live?: { BC: [feed, ...], AB: [...] } }   feeds: live.schema.json (e.g. BC fire orders), merged into their own
  // province's pack only; a feed for the other province or projection is ignored, so one province's feed can't touch the other.
  function prepare(packs) {
    const provinces = (packs.provinces ? packs.provinces.features : []).map(f => ({ id: f.id, rings: f.rings, bb: bboxOf(f.rings) }));
    const P = {}, live = packs.live || {};
    // every key that is a province in the registry and holds a pack: BC today, any province tomorrow
    for (const id of PROVS.ids()) if (packs[id]) P[id] = checkedPack(id, packs[id], live[id]);
    return { provinces, packs: P };
  }
  function checkedPack(id, pack, feeds) { // a pack only ever answers for its own province, in that province's projection
    if (pack.province !== id) throw new Error(`Pack for ${pack.province} offered as ${id}`);
    return preparePack(pack, feeds);
  }
  // Add (or replace) one province's pack after start-up: the page loads a province when the map or a spot gets there,
  // so a phone never parses provinces nobody is looking at. The other provinces' packs are not touched.
  // outline: { id, rings } from a newer provinces.json published with the pack; it replaces that province's outline only.
  function addPack(D, id, pack, feeds, outline) {
    if (!PROVS.get(id) || !pack) return false;
    const pk = checkedPack(id, pack, feeds); // throws on a bad pack before anything changes
    if (outline && outline.id === id && Array.isArray(outline.rings)) D.provinces = D.provinces.filter(p => p.id !== id).concat([{ id, rings: outline.rings, bb: bboxOf(outline.rings) }]);
    D.packs[id] = pk; return true;
  }
  function removePack(D, id) { return delete D.packs[id]; }
  // One prepared feature: the file's own fields, `closed`, `bb` (its box) and `parts` (its outlines, decoded the first
  // time something reads them). One class with the getter on its prototype, not a getter made for each feature: a city's
  // downrange tile holds over 600 000 features, and a getter each doubled what they take of the phone's memory.
  class Feature {
    constructor(f) {
      for (const k in f) if (k !== 'rings' && k !== 'paths') this[k] = f[k];
      this._flat = f.rings || f.paths || []; this._parts = null; // the deltas stay only until they're decoded
      this.closed = !!f.rings; this.bb = bboxOfFlat(this._flat);
    }
    get parts() { if (!this._parts) { this._parts = this._flat.map(decodeRing); this._flat = null; } return this._parts; }
  }
  function prepareLayer(L) {
    if (L.xyz) { // spot elevations: flat [x, y, z, ...] in metres, indexed on a 10 km grid
      const grid = new Map(), C = 10000;
      for (let i = 0; i < L.xyz.length; i += 3) { const k = Math.floor(L.xyz[i] / C) + ',' + Math.floor(L.xyz[i + 1] / C); if (!grid.has(k)) grid.set(k, []); grid.get(k).push(L.xyz[i], L.xyz[i + 1], L.xyz[i + 2]); }
      return Object.assign({}, L, { features: [], grid, cell: C });
    }
    // A feature's outlines are decoded the first time something reads `parts` (a tap near it, the shading, the
    // downrange fan), not at load: most features are never touched in a session. The bbox comes straight from the
    // delta arrays, so the index and every bbox test work without decoding. Same points, same answers.
    const features = L.features ? L.features.map(f => new Feature(f)) : null; // null = layer exists but isn't loaded on this phone (e.g. a region not saved offline)
    const stale = L.stale_extent ? L.stale_extent.map(decodeRing) : null;
    return Object.assign({}, L, { features, staleRings: stale });
  }
  function preparePack(pack, feeds) {
    const proj = projFor(pack.projection);
    if (!proj) throw new Error(`Unknown projection ${pack.projection}`);
    const baseLayers = new Map();
    for (const L of pack.layers) baseLayers.set(L.id, prepareLayer(L));
    const pk = { province: pack.province, projection: pack.projection, built: pack.built, version: pack.version, maxAgeDays: pack.max_age_days || DEFAULT_MAX_AGE_DAYS,
      zone: zoneOf(pack.province), proj, baseLayers, baseRules: pack.rules, liveDecl: pack.live || [], liveFeeds: new Map(), regions: new Map() };
    for (const f of feeds || []) acceptFeed(pk, f);
    applyLive(pk);
    return pk;
  }
  function acceptFeed(pk, f) { // only a feed this pack declares, for this province and projection
    if (!f || f.province !== pk.province || f.projection !== pk.projection || !pk.liveDecl.some(d => d.id === f.feed)) return false;
    const ver = String(f.version || '') + '@' + String(f.built || '');
    pk.liveFeeds.set(f.feed, { raw: f, layers: f.layers.map(L => Object.assign(prepareLayer(L), { ver })) });
    return true;
  }
  function applyLive(pk) {
    const layers = new Map(pk.baseLayers), rules = pk.baseRules.slice(), feeds = {};
    // Downrange regions (Pro tiles of buildings, roads, trails, property lines): the same layer id in several tiles is one layer.
    // (pieces gathered per id and joined once, in region order: the same layer as concatenating tile by tile)
    const pieces = new Map();
    for (const reg of pk.regions.values()) for (const L of reg.layers) {
      const cur = pieces.get(L.id);
      if (cur && cur.first.features) { if (L.features) cur.parts.push(L.features); }
      else pieces.set(L.id, { first: L, parts: L.features ? [L.features] : [] });
    }
    for (const [id, p] of pieces) layers.set(id, Object.assign({}, p.first, { fromRegion: true }, p.first.features ? { features: p.parts.length === 1 ? p.parts[0] : [].concat(...p.parts) } : {}));
    for (const d of pk.liveDecl) {
      const f = pk.liveFeeds.get(d.id); if (!f) continue;
      for (const L of f.layers) layers.set(L.id, L);
      rules.push(...f.raw.rules); for (const r of f.raw.rules) LIVE_RULES.add(r);
      feeds[d.id] = { built: f.raw.built, version: f.raw.version, maxAgeHours: Math.min(d.max_age_hours, f.raw.max_age_hours || d.max_age_hours) };
    }
    pk.layers = layers; pk.rules = rules; pk.feeds = feeds;
  }
  // Add (or replace) a downrange region tile: { province, projection, region, version, built, bbox:[x0,y0,x1,y1], layers }.
  function addRegion(D, region) {
    const pk = region && D.packs[region.province];
    if (!pk || region.projection !== pk.projection || !region.region || !Array.isArray(region.bbox)) return false;
    // only what's read later is kept of the file itself (the prepared layers hold the geometry)
    const raw = { province: region.province, region: region.region, version: region.version, built: region.built };
    pk.regions.set(region.region, { raw, bbox: region.bbox, layers: region.layers.map(prepareLayer) });
    applyLive(pk); return true;
  }
  // Drop a downrange tile (the page keeps a few recent ones; the phone's store still has it, so it can come back).
  function removeRegion(D, prov, region) {
    const pk = D.packs[prov]; if (!pk || !pk.regions.delete(region)) return false;
    pk._roadGraph = null; // Drive here's graph (field.js) holds the roads of every tile it was made from
    applyLive(pk); return true;
  }
  // Swap in a newer live feed (the page fetches fire orders every few hours) without re-preparing the whole pack.
  function setLive(D, feed) {
    const pk = feed && D.packs[feed.province];
    if (!pk || !acceptFeed(pk, feed)) return false;
    applyLive(pk); return true;
  }
  function provinceAt(D, lon, lat) {
    for (const p of D.provinces) if (inBox(p.bb, lon, lat, 0) && inRings(p.rings, lon, lat)) return p.id;
    return null;
  }
  // Where Shootable answers, for the map: the world with a hole for each province it covers (live in the registry, or
  // with a pack on this phone), as one GeoJSON polygon in lon/lat. Holes wind the other way from the outer ring, as map
  // renderers expect. An outage keeps its hole: the province is covered, its answers say the rules aren't loaded.
  function coverageMask(D) {
    const covered = new Set(PROVS.ids('live').concat(Object.keys(D.packs)));
    const area = (r) => { let a = 0; for (let i = 0, n = r.length; i < n; i++) { const p = r[i], q = r[(i + 1) % n]; a += p[0] * q[1] - q[0] * p[1]; } return a / 2; };
    const outer = [[-180, -85], [180, -85], [180, 85], [-180, 85], [-180, -85]]; // counter-clockwise
    const holes = [], ids = [];
    for (const p of D.provinces) {
      if (!covered.has(p.id)) continue; ids.push(p.id);
      for (const r of p.rings) if (r.length >= 3) holes.push(area(r) > 0 ? r.slice().reverse() : r.slice());
    }
    return { ids: [...new Set(ids)], coordinates: [outer, ...holes] };
  }
  // Every province whose outline holds the point. Outlines are drawn a little generously (BC's reaches 500 m past its
  // boundary), so along a provincial border a spot can sit in two: evaluate() then asks both and keeps the stricter answer.
  function provincesAt(D, lon, lat) {
    const out = [];
    for (const p of D.provinces) if (inBox(p.bb, lon, lat, 0) && inRings(p.rings, lon, lat) && !out.includes(p.id)) out.push(p.id);
    return out;
  }

  // ---------- inputs ----------
  // firearm: { class: 'non_restricted'|'restricted'|'prohibited', kind: 'rifle'|'shotgun'|'handgun'|'muzzleloader'|'airgun'|'bow',
  //            projectile: 'shot'|'single', power: 'high'|'low' (air guns) }  → tags matched against rule.applies_to.firearms
  // Air guns: always 'airgun' (BC Wildlife Act s.1 counts any compressed-gas or spring gun as a firearm, so BC closed areas
  // list 'airgun'); plus 'airgun_high' when over both federal thresholds (500 fps / 152.4 m/s and 5.7 J), for rules that
  // follow the Firearms Act / Criminal Code definition. Bows are never firearms under the Wildlife Act.
  function firearmTags(fa) {
    const f = Object.assign({ class: 'non_restricted', kind: 'rifle' }, fa || {});
    const t = new Set(['any']);
    if (f.kind === 'airgun') { t.add('airgun'); if (f.power === 'high') t.add('airgun_high'); return t; }
    if (f.kind === 'bow' || f.kind === 'crossbow') { t.add('bow'); if (f.kind === 'crossbow') t.add('crossbow'); return t; } // a rule listing 'bow' covers crossbows too
    t.add('firearm'); t.add(f.kind); t.add(f.class);
    const proj = f.projectile || (f.kind === 'shotgun' ? 'shot' : 'single');
    t.add(proj === 'shot' ? 'shot' : 'single_projectile');
    return t;
  }
  // A rule's day (dated orders, seasonal closures) is the province's day, not the phone's: a phone on Ontario or Alberta
  // time checking a BC spot at 11:30 pm would otherwise apply tomorrow's rules (Fishable had this bug, Dec 2026). zone:
  // the province's IANA zone (registry `time.zone`, pk.zone); none, or a phone that doesn't know it, keeps the phone's day.
  const DAY_FMT = new Map();
  function dayParts(d, zone) {
    if (zone) {
      let f = DAY_FMT.get(zone);
      if (f === undefined) { try { f = new Intl.DateTimeFormat('en-CA', { timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit' }); } catch (e) { f = null; } DAY_FMT.set(zone, f); }
      if (f) { const o = {}; for (const p of f.formatToParts(d)) o[p.type] = p.value; return [+o.year, +o.month, +o.day]; }
    }
    return [d.getFullYear(), d.getMonth() + 1, d.getDate()];
  }
  const pad2 = (n) => String(n).padStart(2, '0');
  const mmdd = (d, zone) => { const p = dayParts(d, zone); return pad2(p[1]) + '-' + pad2(p[2]); };
  const ymd = (d, zone) => { const p = dayParts(d, zone); return `${p[0]}-${pad2(p[1])}-${pad2(p[2])}`; };
  const zoneOf = (prov) => { try { return (prov && PROVS && PROVS.timeZone && PROVS.timeZone(prov)) || null; } catch (e) { return null; } };
  function inWindow(md, from, to) { return from <= to ? md >= from && md <= to : md >= from || md <= to; }

  // ---------- rule matching ----------
  // rule.where: { everywhere:true } | { layer, features?, inside:true } | { layer, features?, within_m } | { layer, features?, outside:true, within_layer?, within_features? }
  //   | { layer, first: <class> }: the layer's features carry `rank` and `class`; hits when, of the features that hold the
  //     spot, the one with the lowest rank has this class (land worked out by elimination: the first record that covers a
  //     spot decides, as in the sibling apps' land answers)
  const WITHIN = new WeakMap(); // the jurisdiction an outside-the-zones rule is limited to, as one remembered `where`
  const EMPTY = [], MISS = Object.freeze({ ok: false }), HIT = Object.freeze({ ok: true }); // shared answers: hit() runs for every rule at every point
  // Of a ranked layer's features that hold the point, the one with the lowest rank (null: none). skip: classes to pass over.
  function firstAt(fs, x, y, skip) {
    const cand = candidates(fs, x, y, x, y); let best = null;
    for (let k = 0, n = cand ? cand.length : fs.length; k < n; k++) {
      const f = fs[cand ? cand[k] : k];
      if (!f.closed || (best && !((f.rank || 0) < (best.rank || 0))) || !inBox(f.bb, x, y, 0) || (skip && skip.includes(f.class))) continue;
      if (inRings(f.parts, x, y)) best = f;
    }
    return best;
  }
  // Whose land a point is on, as the province's records class it (registry `whose_land`; field.js landAt puts the words
  // to it). From a ranked pack layer: [its class]. From the downrange tiles' parcels: every owner type whose parcel holds
  // the point. [] where the records are here and none covers the point; undefined where they aren't loaded. It says
  // nothing about the rules: no answer reads it.
  function landClasses(pk, spec, x, y) {
    const L = spec && pk.layers.get(spec.layer); if (!L || !L.features) return undefined;
    if (spec.from === 'pack') { const f = firstAt(L.features, x, y, spec.skip); return f ? [f.class] : []; }
    if (![...pk.regions.values()].some(t => inBox(t.bbox, x, y, 0))) return undefined;
    const fs = L.features, cand = candidates(fs, x, y, x, y), out = [];
    for (let k = 0, n = cand ? cand.length : fs.length; k < n; k++) {
      const f = fs[cand ? cand[k] : k];
      if (f.closed && inBox(f.bb, x, y, 0) && inRings(f.parts, x, y) && !out.includes(f.name || '')) out.push(f.name || '');
    }
    return out;
  }
  function hit(pk, where, x, y) {
    if (where.everywhere) return HIT;
    const L = pk.layers.get(where.layer);
    if (!L) return { missing: where.layer };
    if (!L.features) return { unloaded: where.layer };
    if (where.first !== undefined) {
      const best = firstAt(L.features, x, y);
      return best && best.class === where.first ? { ok: true, feature: best, d: 0 } : MISS;
    }
    const pad = where.within_m || 0;
    let inside = null, near = null;
    const feats = L.features, named = where.features ? whereList(feats, where) : null;
    const list = named ? (inBox(named.bb, x, y, pad) ? named.out : EMPTY) : candidates(feats, x - pad, y - pad, x + pad, y + pad);
    for (let k = 0, n = list ? list.length : feats.length; k < n; k++) {
      const f = feats[list ? list[k] : k];
      if (!inBox(f.bb, x, y, pad)) continue;
      if (f.closed && inRings(f.parts, x, y)) { inside = f; break; }
      if (pad) { const d = distToParts(f.parts, x, y, f.closed); if (d <= pad && (!near || d < near.d)) near = { f, d }; }
    }
    if (where.outside) { // "shooting only inside mapped zones" (e.g. a bylaw's permitted areas): hit = inside the jurisdiction but outside every zone
      if (inside) return MISS;
      if (where.within_layer) { let ww = WITHIN.get(where); if (!ww) { ww = { layer: where.within_layer, features: where.within_features, inside: true }; WITHIN.set(where, ww); } const w = hit(pk, ww, x, y); return w.ok ? { ok: true, feature: w.feature } : w; }
      return { ok: true };
    }
    if (inside) return { ok: true, feature: inside, d: 0 };
    if (near) return { ok: true, feature: near.f, d: near.d };
    return MISS;
  }

  // day / md: ymd(when) and mmdd(when), passed in by callers that check many rules for one moment
  function ruleApplies(rule, tags, when, activity, day, md) {
    const a = rule.applies_to || {};
    const acts = a.activities || ['target_shooting'];
    if (!acts.includes(activity)) return false;
    const fs = a.firearms || ['firearm'];
    let any = false; for (const f of fs) if (tags.has(f)) { any = true; break; }
    if (!any) return false;
    const c = rule.conditions;
    if (!c) return true;
    if (c.valid_from || c.valid_to) {
      const d = day || ymd(when);
      if (c.valid_from && d < c.valid_from) return false;
      if (c.valid_to && d > c.valid_to) return false;
    }
    if (c.season && !inWindow(md || mmdd(when), c.season.from, c.season.to)) return false;
    return true;
  }
  // The rules that apply for one firearm, moment and activity (the same for every point of one answer).
  // Remembered per pack rule list, firearm, day and activity: the list only changes with those (a new pack or feed
  // replaces pk.rules), and the same array back lets its spatial plan (planFor) be reused across answers. Callers
  // read the list, never change it.
  // now: a plan for another day (Plan a day). The pack's rules are taken for that day (seasonal closures, dated
  // orders), the live feeds' rules (fire orders) for now: an order in force today is assumed still in force then, and
  // one that starts later isn't published yet. The answer says both can change before the day.
  function applicable(pk, tags, when, activity, now) {
    const z = pk.zone, day = ymd(when, z), md = mmdd(when, z), plan = now && ymd(now, z) !== day ? now : null;
    let c = APPLICABLE.get(pk.rules); if (!c) { c = new Map(); APPLICABLE.set(pk.rules, c); }
    const k = [...tags].sort().join(',') + '|' + day + '|' + activity + (plan ? '|now ' + ymd(plan, z) : '');
    let out = c.get(k);
    if (!out) {
      const nd = plan && ymd(plan, z), nmd = plan && mmdd(plan, z);
      out = pk.rules.filter(rule => plan && LIVE_RULES.has(rule) ? ruleApplies(rule, tags, plan, activity, nd, nmd) : ruleApplies(rule, tags, when, activity, day, md));
      if (c.size > 32) c.clear(); c.set(k, out);
    }
    return out;
  }
  const LIVE_RULES = new WeakSet(); // rules that came from a live feed (applyLive)
  const APPLICABLE = new WeakMap();
  // Which of a rule list can hit near a point: most rules name one town's or one area's features, and a point is near
  // very few of them. Rules that name loaded features go in a grid by the box around those features (plus their
  // distance); every other rule (everywhere, a whole layer, outside-the-zones, a missing or unloaded layer) is always
  // asked. A rule left out could only have missed (hit() checks the same box first), so the checks are the same as
  // asking every rule, in the same order. Remembered per rule list and pack layers (a downrange tile or feed swaps those).
  const PLAN_CELL = 20000, PLAN_MAX_CELLS = 256, PLANS = new WeakMap();
  function planFor(pk, rules) {
    const p = PLANS.get(rules);
    if (p && p.layers === pk.layers) return p;
    const always = [], cells = new Map();
    for (let i = 0; i < rules.length; i++) {
      const w = rules[i].where, L = w.layer ? pk.layers.get(w.layer) : null;
      if (!w.features || w.outside || w.first !== undefined || !L || !L.features) { always.push(i); continue; }
      const bb = whereList(L.features, w).bb, pad = w.within_m || 0;
      if (!isFinite(bb[0])) continue; // names no feature in the layer: it never hits
      const x0 = Math.floor((bb[0] - pad) / PLAN_CELL), x1 = Math.floor((bb[2] + pad) / PLAN_CELL), y0 = Math.floor((bb[1] - pad) / PLAN_CELL), y1 = Math.floor((bb[3] + pad) / PLAN_CELL);
      if ((x1 - x0 + 1) * (y1 - y0 + 1) > PLAN_MAX_CELLS) { always.push(i); continue; }
      for (let cx = x0; cx <= x1; cx++) for (let cy = y0; cy <= y1; cy++) { const k = cx * 65536 + cy; const a = cells.get(k); if (a) a.push(i); else cells.set(k, [i]); }
    }
    const plan = { layers: pk.layers, always, cells, merged: new Map() };
    PLANS.set(rules, plan); return plan;
  }
  // Indexes (ascending) of the rules to ask at a point.
  function rulesNear(pk, rules, x, y) {
    const plan = planFor(pk, rules), k = Math.floor(x / PLAN_CELL) * 65536 + Math.floor(y / PLAN_CELL);
    let m = plan.merged.get(k);
    if (!m) { const c = plan.cells.get(k); m = c ? mergeSorted(plan.always, c) : plan.always; if (plan.merged.size > 4096) plan.merged.clear(); plan.merged.set(k, m); }
    return m;
  }
  // A date the data carries that can't be read is treated as too old: the answer says so instead of skipping the check.
  const ageOf = (when, iso, unit) => { const t = Date.parse(iso); return Number.isFinite(t) ? (when - t) / unit : Infinity; };

  function cite(rule, L) {
    return { rule: rule.id, title: rule.title, instrument: rule.citation && rule.citation.instrument, section: rule.citation && rule.citation.section,
      url: rule.citation && rule.citation.url, layer: L ? L.id : null, data_as_of: (rule.data && rule.data.data_as_of) || (L && L.data_as_of) || null };
  }

  // Unmappable conditions: settled only when a resolver layer is loaded (BC Pro parcels), else NOT CONFIRMED.
  function unmapped(pk, rule, x, y) {
    const out = [];
    for (const u of (rule.conditions && rule.conditions.unmapped) || []) {
      if (u.kind === 'lot_size_min_ha') {
        const parcels = pk.layers.get('parcels');
        if (parcels && parcels.features) {
          const p = containing(parcels.features, x, y);
          if (p && typeof p.area_ha === 'number') { if (p.area_ha >= u.value) { out.push({ resolved: 'clear' }); continue; } out.push({ resolved: 'prohibited', why: `Parcel is ${p.area_ha} ha, under the ${u.value} ha minimum` }); continue; }
        }
        out.push({ why: `Only you can confirm the lot is at least ${u.value} ha` });
      } else if (u.kind === 'dwelling_setback') out.push({ why: `Only you can confirm you're at least ${u.distance_m} m from any dwelling` });
      else out.push({ why: u.note || 'A condition the maps can\'t settle' });
    }
    return out;
  }

  // "{distance}" in a summary (a within_m rule: an active wildfire) becomes how far the feature is from the spot
  function distanceWords(d) {
    if (!(d > 0)) return 'here';
    return d < 950 ? `about ${Math.max(100, Math.round(d / 100) * 100)} m away` : `about ${d < 9500 ? Math.round(d / 1000 * 2) / 2 : Math.round(d / 1000)} km away`;
  }
  // ---------- evaluation at one projected point ----------
  // rules: applicable(pk, tags, when, activity), worked out once per answer
  function checkPoint(pk, x, y, rules) {
    const checks = [], near = rulesNear(pk, rules, x, y);
    for (let ri = 0; ri < near.length; ri++) {
      const rule = rules[near[ri]];
      const L = rule.where.layer ? pk.layers.get(rule.where.layer) : null;
      const h = hit(pk, rule.where, x, y);
      if (h.missing || h.unloaded) {
        checks.push({ status: 'unconfirmed', key: 'layer', why: h.missing ? `Layer "${h.missing}" isn't in this build` : `${L ? L.title : h.unloaded} isn't loaded on this phone`, cite: cite(rule, L) });
        continue;
      }
      if (!h.ok) continue;
      if (rule.status === 'stale') { checks.push({ status: 'unconfirmed', key: 'stale', why: 'The source changed and is being re-verified', cite: cite(rule, L) }); continue; }
      let unm = false; // a prohibition this spot may fall under, kept Not confirmed by a condition no map shows
      let status = rule.effect === 'prohibited' ? 'prohibited' : rule.effect === 'unconfirmed' ? 'unconfirmed' : 'condition';
      let why = rule.summary.includes('{distance}') ? rule.summary.replace('{distance}', distanceWords(h.d)) : rule.summary;
      if (status === 'prohibited') {
        const u = unmapped(pk, rule, x, y);
        if (u.some(v => v.resolved === 'clear')) continue; // a mapped condition shows the rule doesn't reach this spot
        if (u.some(v => !v.resolved)) { status = 'unconfirmed'; unm = true; why = `${rule.summary} ${u.filter(v => !v.resolved).map(v => v.why).join('; ')}.`; }
      }
      checks.push({ status, key: rule.kind, ...(unm ? { unmapped: true } : {}), ...(rule.conditions && rule.conditions.time_of_day ? { time_of_day: rule.conditions.time_of_day } : {}), why, d: h.d, feature: h.feature ? (h.feature.name || h.feature.id) : null, exceptions: rule.exceptions || [], cite: cite(rule, L) });
    }
    // Layer health: required layers must be present, loaded and (where the point falls in a stale extent) re-verified.
    for (const L of pk.layers.values()) {
      if (!L.required) continue;
      if (!L.features) checks.push({ status: 'unconfirmed', key: 'layer', why: `${L.title} isn't loaded on this phone`, cite: { layer: L.id, data_as_of: L.data_as_of } });
      else if (L.status === 'stale' && (!L.staleRings || inRings(L.staleRings, x, y))) checks.push({ status: 'unconfirmed', key: 'stale', why: `${L.title}: the source changed and is being re-verified`, cite: { layer: L.id, data_as_of: L.data_as_of } });
    }
    // Local bylaw coverage: a point inside a jurisdiction we haven't researched or verified is NOT CONFIRMED.
    const J = pk.layers.get('jurisdictions');
    if (J && J.features) {
      const j = containing(J.features, x, y);
      // the seam: what lies under every local government (packlib.unclaimed), so a spot in the few-metre gap that two
      // outlines simplified one by one leave between them (bug review 2026-12-18: clear between Richmond and Vancouver,
      // "across the border" in Calgary) is Not confirmed, and says why, instead of borrowing no one's bylaws. It also lies
      // under water and ground no outline holds (BC: Barkley Sound, some lakes; bug pass 2026-12-19), so the words cover both
      if (j && j.kind === 'seam') checks.push({ status: 'unconfirmed', key: 'seam', cite: { layer: 'jurisdictions', data_as_of: J.data_as_of },
        why: 'No local government\'s outline on Shootable\'s map holds this spot. Most often it is on the line between two local governments, where the outlines are only good to a few metres: check a spot a few metres to either side for that side\'s answer. Out on water or ground the outlines leave out, ask the nearest local government.' });
      else if (j && j.coverage !== 'verified') checks.push({ status: 'unconfirmed', key: 'bylaw_coverage', feature: j.name, cite: { layer: 'jurisdictions', data_as_of: J.data_as_of },
        why: j.coverage === 'map_pending' ? `${j.name}'s bylaw sets where shooting is allowed on a map that isn't in Shootable yet`
          : j.coverage === 'stale' ? `${j.name}'s bylaw changed since it was checked and is being re-verified` : `Local bylaws for ${j.name} aren't verified yet` });
    }
    return checks;
  }

  // ---------- mapped buildings near the spot (downrange region tiles, when loaded) ----------
  // A condition rule with conditions.building_check_m (BC Sch 3 item 19: 100 m from dwellings and occupied buildings)
  // is checked against the mapped buildings: one within that distance (plus the GPS accuracy) makes the answer
  // NOT CONFIRMED, because only the person can tell a dwelling from a shed. None within it keeps the condition (maps
  // miss buildings, so an empty map never clears anything). Without tiles covering the circle nothing changes.
  // Answer-only: map shading and whereToGo (stateAt) don't look at buildings.
  // lon/lat of a projected point near (lon0, lat0): Newton steps on the forward projection (sub-centimetre within a few km)
  function unproject(pk, lon0, lat0, X, Y) {
    let lon = lon0, lat = lat0;
    for (let i = 0; i < 6; i++) {
      const [x, y] = pk.proj(lon, lat), e = 1e-5, [x1, y1] = pk.proj(lon + e, lat), [x2, y2] = pk.proj(lon, lat + e);
      const a = (x1 - x) / e, b = (x2 - x) / e, c = (y1 - y) / e, d = (y2 - y) / e, det = a * d - b * c, ex = X - x, ey = Y - y;
      lon += (d * ex - b * ey) / det; lat += (-c * ex + a * ey) / det;
      if (Math.abs(ex) + Math.abs(ey) < 0.01) break;
    }
    return [+lon.toFixed(7), +lat.toFixed(7)];
  }
  const DIRS = ['north', 'northeast', 'east', 'southeast', 'south', 'southwest', 'west', 'northwest'];
  function nearestBuilding(pk, lon, lat, x, y, R) {
    const tiles = [...pk.regions.values()];
    if (!tiles.length) return { covered: false };
    const ring = [[x, y]]; for (let k = 0; k < 8; k++) ring.push([x + R * Math.cos(k * Math.PI / 4), y + R * Math.sin(k * Math.PI / 4)]);
    const layers = [...pk.layers.values()].filter(L => L.downrange === 'building' && L.features);
    if (!layers.length || !ring.every(([px, py]) => tiles.some(t => inBox(t.bbox, px, py, 0)))) return { covered: false };
    let best = null;
    for (const L of layers) {
      const feats = L.features, list = candidates(feats, x - R, y - R, x + R, y + R);
      for (let k = 0, n = list ? list.length : feats.length; k < n; k++) {
        const f = feats[list ? list[k] : k];
        if (!inBox(f.bb, x, y, R)) continue;
        const d = f.closed && inRings(f.parts, x, y) ? 0 : distToParts(f.parts, x, y, f.closed);
        if (d <= R && (!best || d < best.d)) best = { d, f, L };
      }
    }
    if (!best) return { covered: true, nearest: null, layer: layers[0] };
    // true bearing to the building's centre: grid north differs from true north by a few degrees in BC Albers / AB 10-TM
    const [nx, ny] = pk.proj(lon, lat + 0.001), north = Math.atan2(nx - x, ny - y);
    const bb = best.f.bb, g = Math.atan2((bb[0] + bb[2]) / 2 - x, (bb[1] + bb[3]) / 2 - y);
    const deg = ((g - north) / D2R + 360) % 360;
    // its outline in lon/lat for the page to draw (first part, at most 200 points)
    const outline = (best.f.parts[0] || []).slice(0, 200).map(([px, py]) => unproject(pk, lon, lat, px, py));
    return { covered: true, nearest: { d: Math.round(best.d), bearing_deg: Math.round(deg), dir: DIRS[Math.round(deg / 45) % 8], id: best.f.id, ring: outline }, layer: best.L };
  }
  function buildingCheck(pk, lon, lat, x, y, rules, checks, acc) {
    let out = null;
    for (const rule of rules) {
      const m = rule.conditions && rule.conditions.building_check_m; if (!m) continue;
      const c = checks.find(k => k.cite && k.cite.rule === rule.id && k.status === 'condition'); if (!c) continue;
      const nb = nearestBuilding(pk, lon, lat, x, y, m + acc);
      out = { rule: rule.id, distance_m: m, covered: nb.covered, nearest: nb.nearest || null };
      if (!nb.covered) continue;
      const L = nb.layer;
      if (nb.nearest) {
        const n = nb.nearest, where = n.d === 0 ? "You're inside a mapped building's outline" : `A mapped building is about ${n.d} m ${n.dir} of this spot`;
        Object.assign(c, { status: 'unconfirmed', key: 'building_near', d: n.d,
          why: `${where}${n.d > m ? ` (within ${m} m allowing for your GPS accuracy)` : ''}. ${rule.summary} Only you can confirm what the building is.`,
          cite: Object.assign({}, c.cite, { layer: L.id, data_as_of: L.data_as_of }) });
      } else c.why = `${rule.summary} No building is mapped within ${m} m, but maps miss some.`;
    }
    return out;
  }

  const rank = { prohibited: 2, unconfirmed: 1, clear: 0 };
  function stateOf(checks) {
    if (checks.some(c => c.status === 'prohibited')) return 'prohibited';
    if (checks.some(c => c.status === 'unconfirmed')) return 'unconfirmed';
    return 'clear';
  }

  // ---------- public: evaluate a spot ----------
  // q: { lon, lat, accuracy_m?, firearm?, when?: Date, activity?: 'target_shooting', now?: Date }
  // now (Plan a day): the real moment when `when` is a planned day. The pack's rules answer for that day; fire orders
  // and the age of the data are taken as of now (see applicable), and the answer carries a `plan` condition saying so.
  function evaluate(D, q) {
    const when = q.when ? new Date(q.when) : new Date(), activity = q.activity || 'target_shooting', tags = firearmTags(q.firearm);
    const here = q.province ? [q.province] : provincesAt(D, q.lon, q.lat);
    if (here.length > 1) return borderAnswer(D, q, here);
    const prov = here[0] || null, z = zoneOf(prov);
    const now = q.now ? new Date(q.now) : null, plan = now && ymd(now, z) !== ymd(when, z) ? now : null, ageAt = plan || when;
    const base = { engine: ENGINE_VERSION, at: when.toISOString(), lon: q.lon, lat: q.lat, province: prov };
    if (plan) base.plan = { day: ymd(when, z), asOf: plan.toISOString() };
    // no outline for a covered province whose box holds the spot (the outlines file didn't load): that isn't "outside",
    // it's not knowing which province this is, and the answer says so
    if (!prov) {
      const unknown = PROVS.ids('live').filter(id => !D.provinces.some(p => p.id === id) && PROVS.touching([q.lon, q.lat, q.lon, q.lat], ['live']).includes(id));
      if (unknown.length) return finish(Object.assign(base, { checks: [{ status: 'unconfirmed', key: 'outlines', why: `Shootable couldn't load where ${PROVS.list(unknown.map(PROVS.short))} ends, so it can't tell which province this spot is in. Restart the app; with signal it downloads them again.` }] }));
      return finish(Object.assign(base, { checks: [{ status: 'unconfirmed', key: 'outside', why: PROVS.coverageLine() }] }));
    }
    const pk = D.packs[prov];
    // No pack for a province the app covers is an outage; for one it doesn't cover yet, it is simply not covered.
    if (!pk) return finish(Object.assign(base, { checks: [PROVS.ids('live').includes(prov) || !PROVS.get(prov)
      ? { status: 'unconfirmed', key: 'pack', why: `${PROVS.short(prov)} rules aren't available right now. ${Object.keys(D.packs).length ? 'Other provinces are unaffected.' : 'Open Shootable with signal to load them.'}` }
      : { status: 'unconfirmed', key: 'outside', why: PROVS.coverageLine() }] }));
    const [x, y] = pk.proj(q.lon, q.lat);
    const rules = applicable(pk, tags, when, activity, plan);
    const checks = checkPoint(pk, x, y, rules);
    // Outside every feature of a jurisdictions layer that covers all of its province (the pack says `wall_to_wall`;
    // land in no local government has features of its own, packlib.unclaimed): the spot is in the margin drawn round the province's outline, across the border into a
    // province or state Shootable doesn't cover (Lloydminster's Saskatchewan side answered No prohibition found, QA
    // 2026-12-17). Where another covered province's outline also holds the spot, that province answers for it.
    const JW = pk.layers.get('jurisdictions');
    if (JW && JW.wall_to_wall && JW.features && !containing(JW.features, x, y) && provincesAt(D, q.lon, q.lat).length <= 1)
      checks.push({ status: 'unconfirmed', key: 'outside', why: `This spot is past the edge of ${PROVS.short(prov)} on Shootable's map, so it may be across the border. ${PROVS.coverageLine()}`, cite: { layer: 'jurisdictions', data_as_of: JW.data_as_of } });
    const buildings = buildingCheck(pk, q.lon, q.lat, x, y, rules, checks, Math.max(0, q.accuracy_m || 0));
    const ageDays = ageOf(ageAt, pk.built, 864e5);
    if (!(ageDays <= pk.maxAgeDays)) checks.push({ status: 'unconfirmed', key: 'data_age', why: Number.isFinite(ageDays) ? `Rule data is ${Math.floor(ageDays)} days old. Update it with signal before relying on it.` : 'The rule data has no readable build date. Update it with signal before relying on it.', cite: { data_as_of: String(pk.built || '').slice(0, 10) || null } });
    // Live feeds (fire orders): a required feed that's missing or too old can't be assumed clear.
    for (const d of pk.liveDecl) {
      if (d.required === false) continue;
      const f = pk.feeds[d.id];
      if (!f) { checks.push({ status: 'unconfirmed', key: 'live', why: `${d.title} haven't been downloaded yet. Get signal once to check them.`, cite: { layer: d.id, data_as_of: null } }); continue; }
      const h = ageOf(ageAt, f.built, 36e5);
      if (!(h <= f.maxAgeHours)) checks.push({ status: 'unconfirmed', key: 'live', why: Number.isFinite(h) ? `${d.title} were last updated ${h < 48 ? Math.floor(h) + ' hours' : Math.floor(h / 24) + ' days'} ago. Get signal to update them.` : `${d.title} have no readable update time. Get signal to update them.`, cite: { layer: d.id, data_as_of: String(f.built || '').slice(0, 10) || null } });
    }

    // Boundary uncertainty: a ring at the GPS accuracy. Prohibited on the ring but not at the centre → NOT CONFIRMED.
    const r = Math.max(0, q.accuracy_m || 0);
    if (r > 0 && stateOf(checks) !== 'prohibited') {
      for (let k = 0; k < RING_POINTS; k++) {
        const a = 2 * Math.PI * k / RING_POINTS, rc = checkPoint(pk, x + r * Math.cos(a), y + r * Math.sin(a), rules);
        const near = rc.find(c => c.status === 'prohibited') || (!checks.some(c => c.key === 'bylaw_coverage') && rc.find(c => c.key === 'bylaw_coverage'));
        if (near) { checks.push({ status: 'unconfirmed', key: 'edge', why: `Within ${Math.round(r)} m (your GPS accuracy) of: ${near.why}`, cite: near.cite }); break; }
      }
    }
    // GPS accuracy disclaimer on a clear answer (Milan, 2026-11-23): the ring only looks for Prohibited areas, so an area
    // that answers Not confirmed can still begin within the fix. Said, not applied: the state doesn't change.
    if (r > 0 && stateOf(checks) === 'clear') checks.push({ status: 'condition', key: 'gps_accuracy', why: `Your GPS position is accurate to about ${Math.round(r)} m. Within that distance this answer looks for prohibitions, not for areas still being checked. If a boundary on the map is close, move well clear of it or wait for a better fix under open sky.` });
    // A plan is today's knowledge applied to another day: said on every plan, whatever the answer.
    if (plan) checks.push({ status: 'condition', key: 'plan', why: pk.liveDecl.length
      ? 'Planned ahead: seasonal and dated rules are for that day; fire orders are today\'s and can be added or lifted before then. Check again on the day, with signal.'
      : 'Planned ahead: seasonal and dated rules are for that day. Rules can change before then. Check again on the day, with signal.' });
    const rulesChecked = rules.map(rl => rl.id);
    const layers = [...pk.layers.values()].map(L => ({ id: L.id, title: L.title, data_as_of: L.data_as_of, status: L.features ? (L.status || 'verified') : 'not_loaded' }));
    // the municipality or electoral area the spot is in (name and kind only), for the page's prompts; null when unknown
    const JL = pk.layers.get('jurisdictions'), jf = JL && JL.features ? containing(JL.features, x, y) : null;
    const jurisdiction = jf ? { name: jf.name || null, kind: jf.kind || null, ...(jf.group ? { group: jf.group } : {}) } : null; // group: the regional district a municipality sits in (the spot's time zone is read from it)
    return finish(Object.assign(base, { checks, x, y, rulesChecked, layers, jurisdiction, buildings, pack: { version: pk.version, built: pk.built }, live: pk.feeds }));
  }

  // A spot inside two provinces' outlines (the strip along a border): each province answers from its own pack and the
  // stricter answer is the answer, so one province's pack can never clear a spot that is really in the other. If one
  // of them can't answer (no pack, or not covered yet), the answer is at best Not confirmed, and says why.
  function borderAnswer(D, q, ids) {
    const each = ids.map(id => evaluate(D, Object.assign({}, q, { province: id })));
    each.sort((a, b) => (rank[b.state] || 0) - (rank[a.state] || 0)); // prohibited, then unconfirmed, then clear
    const ans = each[0], names = PROVS.list(ids.map(PROVS.short));
    ans.border = ids;
    // said on every border answer, naming the province whose rules decided a stricter one (multi-province UX 2026-11-29)
    ans.checks.push({ status: 'condition', key: 'border', why: ans.state === 'clear'
      ? `This spot is on the boundary between ${names}. Both provinces' rules were checked. Know which side you are on: the rules differ.`
      : `This spot is on the boundary between ${names}. Both provinces' rules were checked; this answer is ${PROVS.short(ans.province)}'s, the stricter of the two. Know which side you are on.` });
    return finish(ans);
  }

  function finish(ans) {
    const state = stateOf(ans.checks);
    ans.checks.sort((a, b) => (rank[b.status] || 0) - (rank[a.status] || 0));
    const sources = new Map();
    for (const c of ans.checks) if (c.cite && c.cite.layer) sources.set(c.cite.layer, c.cite.data_as_of);
    return Object.assign(ans, {
      state, label: STATE[state],
      conditions: ans.checks.filter(c => c.status === 'condition').map(c => c.why),
      sources: [...sources].map(([layer, data_as_of]) => ({ layer, data_as_of })),
    });
  }

  // ---------- downrange check (Pro): what's mapped in the line of fire, out to the danger distance ----------
  // q: { lon, lat, bearing_deg (true north), arc_deg (whole width, default 20), cartridge (cartridges.json entry) or
  //      distance_m, elevation_m? (GPS altitude; else the pack's spot elevations; else 1500 m, the long side) }
  // Every layer with a `downrange` role is scanned: region tiles (buildings, roads, trails, property lines, rail) and the
  // pack's own areas (parks, closed areas, reserves, recreation sites). A feature counts when any part of it lies inside the
  // wedge; its distance is the nearest such part. Inside a polygon (a park you're standing in) is 0 m.
  // Elevation at a projected point from the pack's spot elevations: the highest within 6 km (spot heights sit on rises,
  // and higher means thinner air and a longer range, so this errs long), else the nearest within 25 km, else null.
  function elevationAt(pk, x, y) {
    const L = pk.layers.get('elevation'); if (!L || !L.grid) return null;
    const C = L.cell, cx = Math.floor(x / C), cy = Math.floor(y / C);
    let best = null, near = null;
    for (let i = -3; i <= 3; i++) for (let j = -3; j <= 3; j++) {
      const a = L.grid.get((cx + i) + ',' + (cy + j)); if (!a) continue;
      for (let k = 0; k < a.length; k += 3) { const d = Math.hypot(a[k] - x, a[k + 1] - y);
        if (d <= 6000 && (best === null || a[k + 2] > best)) best = a[k + 2];
        if (d <= 25000 && (!near || d < near.d)) near = { d, z: a[k + 2] }; }
    }
    return best !== null ? best : near ? near.z : null;
  }
  // A cartridge's danger distance at an elevation: its maximum range interpolated from range_by_elevation_m, rounded up
  // to round_m (100 m; 50 m for shot and arrows). Same rule as scripts/cartridges/build_cartridges.py.
  function dangerDistance(cart, elevation_m) {
    const t = cart && cart.range_by_elevation_m; if (!t || !t.length) return cart && cart.danger_distance_m || null;
    const e = Math.max(t[0][0], Math.min(t[t.length - 1][0], elevation_m || 0)); let r = t[t.length - 1][1];
    for (let i = 1; i < t.length; i++) if (e <= t[i][0]) { r = t[i - 1][1] + (t[i][1] - t[i - 1][1]) * (e - t[i - 1][0]) / (t[i][0] - t[i - 1][0]); break; }
    const step = cart.round_m || 100; return Math.ceil(r / step - 1e-9) * step;
  }
  const DR_ORDER = ['building', 'road', 'trail', 'rail', 'property_line', 'park', 'closed_area', 'reserve', 'rec_site'];
  function downrange(D, q) {
    const prov = provinceAt(D, q.lon, q.lat), pk = prov && D.packs[prov];
    if (!pk) return { ok: false, why: prov ? 'Rules for this province aren\'t loaded' : PROVS.coverageLine() };
    const [ox, oy] = pk.proj(q.lon, q.lat);
    let elev = Number.isFinite(q.elevation_m) ? q.elevation_m : null, elevSrc = elev !== null ? 'gps' : null;
    if (elev === null) { elev = elevationAt(pk, ox, oy); elevSrc = elev !== null ? 'spot_heights' : null; }
    if (elev === null) { elev = 1500; elevSrc = 'assumed'; }
    const R = q.cartridge ? dangerDistance(q.cartridge, elev) : q.distance_m, arc = Math.max(2, Math.min(180, q.arc_deg || 20)), half = arc / 2 * D2R;
    if (!(R > 0)) return { ok: false, why: 'Pick a firearm and cartridge first' };
    if (q.distance_only) return { ok: true, province: prov, lon: q.lon, lat: q.lat, distance_m: R, elevation_m: Math.round(elev), elevation_source: elevSrc }; // how far, before the tiles for it are fetched
    // grid bearing: project a point a short way along the true bearing (Albers and 10-TM north isn't true north)
    const b = (q.bearing_deg || 0) * D2R, step = 0.002;
    const [tx, ty] = pk.proj(q.lon + Math.sin(b) * step / Math.cos(q.lat * D2R), q.lat + Math.cos(b) * step);
    const th = Math.atan2(tx - ox, ty - oy), ux = Math.sin(th), uy = Math.cos(th), tanH = Math.tan(Math.min(half, 89 * D2R));
    // sector bbox, and whether downloaded region tiles cover it
    const pts = [[ox, oy]];
    for (let k = 0; k <= 8; k++) { const a = th - half + 2 * half * k / 8; pts.push([ox + R * Math.sin(a), oy + R * Math.cos(a)], [ox + R / 2 * Math.sin(a), oy + R / 2 * Math.cos(a)]); }
    const sb = bboxOf([pts]);
    const tiles = [...pk.regions.values()];
    const covered = pts.every(([x, y]) => tiles.some(t => inBox(t.bbox, x, y, 0)));
    const dataIn = covered ? 'all' : pts.some(([x, y]) => tiles.some(t => inBox(t.bbox, x, y, 0))) ? 'part' : 'none'; // how much of the arc has downloaded tiles
    // the t-interval of segment A→B inside the wedge (local coords, origin at the shooter), then the nearest point in it
    const segAt = [0, 0];
    const segIn = (ax, ay, bx, by) => {
      let t0 = 0, t1 = 1;
      const clip = (c0, c1) => { // keep c0 + (c1 - c0) t >= 0
        if (c0 < 0 && c1 < 0) return false;
        if (c0 >= 0 && c1 >= 0) return true;
        const t = c0 / (c0 - c1); if (c0 < 0) t0 = Math.max(t0, t); else t1 = Math.min(t1, t); return t0 <= t1;
      };
      const dot = (x, y) => x * ux + y * uy, crs = (x, y) => ux * y - uy * x; // crs > 0: left of the line of fire
      if (!clip(dot(ax, ay), dot(bx, by))) return Infinity;
      if (!clip(tanH * dot(ax, ay) - crs(ax, ay), tanH * dot(bx, by) - crs(bx, by))) return Infinity;
      if (!clip(tanH * dot(ax, ay) + crs(ax, ay), tanH * dot(bx, by) + crs(bx, by))) return Infinity;
      const dx = bx - ax, dy = by - ay, l2 = dx * dx + dy * dy;
      let t = l2 ? -(ax * dx + ay * dy) / l2 : 0; t = Math.max(t0, Math.min(t1, t));
      segAt[0] = ax + t * dx; segAt[1] = ay + t * dy; // the nearest point itself, for the caller that keeps it
      return Math.hypot(segAt[0], segAt[1]);
    };
    // A feature whose box lies wholly behind the shooter or wholly past one edge of the wedge can't be in it (each is a
    // half-plane, so a box with all four corners outside one is outside it): the same test segIn makes per segment, once.
    const outsideWedge = (bb) => {
      let back = 0, left = 0, right = 0;
      for (let k = 0; k < 4; k++) { const x = (k & 1 ? bb[2] : bb[0]) - ox, y = (k & 2 ? bb[3] : bb[1]) - oy, dt = x * ux + y * uy, cr = ux * y - uy * x;
        if (dt < 0) back++; if (tanH * dt - cr < 0) left++; if (tanH * dt + cr < 0) right++; }
      return back === 4 || left === 4 || right === 4;
    };
    const used = []; let items = [];
    // A segment wholly to one side of the sector's box can't reach the wedge within R. The box above is drawn through
    // sampled arc points, so it is widened by the most the arc can bulge between samples (plus a metre): nothing that
    // could count is passed over, and on a long outline (a closed area of 40 000 points) most segments are.
    const bulge = R * (1 - Math.cos(half / 8)) + 1, sx0 = sb[0] - bulge, sy0 = sb[1] - bulge, sx1 = sb[2] + bulge, sy1 = sb[3] + bulge;
    for (const L of pk.layers.values()) {
      if (!L.downrange || !L.features) continue;
      used.push({ id: L.id, title: L.title, data_as_of: L.data_as_of, role: L.downrange });
      const asLines = L.downrange === 'property_line';
      for (const f of nearby(L.features, sb[0], sb[1], sb[2], sb[3])) {
        if (f.bb[2] < sb[0] || f.bb[0] > sb[2] || f.bb[3] < sb[1] || f.bb[1] > sb[3]) continue;
        if (outsideWedge(f.bb)) continue;
        let d = Infinity, nx = 0, ny = 0;
        if (f.closed && !asLines && inBox(f.bb, ox, oy, 0) && inRings(f.parts, ox, oy)) d = 0;
        else for (const p of f.parts) {
          const n = p.length, last = f.closed ? n : n - 1;
          for (let i = 0; i < last; i++) { const a = p[i], c = p[(i + 1) % n];
            if ((a[0] < sx0 && c[0] < sx0) || (a[0] > sx1 && c[0] > sx1) || (a[1] < sy0 && c[1] < sy0) || (a[1] > sy1 && c[1] > sy1)) continue;
            const v = segIn(a[0] - ox, a[1] - oy, c[0] - ox, c[1] - oy); if (v < d) { d = v; nx = segAt[0]; ny = segAt[1]; } }
          if (p.length === 1) { const v = segIn(p[0][0] - ox, p[0][1] - oy, p[0][0] - ox, p[0][1] - oy); if (v < d) { d = v; nx = segAt[0]; ny = segAt[1]; } }
        }
        // xy: the nearest point in the fan, projected metres from the shooter (field.js asks whether it's in view)
        if (d <= R) items.push({ role: L.downrange, layer: L.id, id: f.id, name: f.name || null, d: Math.round(d), xy: [Math.round(nx), Math.round(ny)] });
      }
    }
    items.sort((a, b) => a.d - b.d);
    // a road or parcel cut at a tile edge appears in both tiles under one id: keep its nearest piece
    const seen = new Set();
    items = items.filter(it => { const k = it.layer + '|' + it.id; if (seen.has(k)) return false; seen.add(k); return true; }); // never items.push(...kept): a city has 100 000+ of them, more than a call can take
    const byRole = {};
    for (const it of items) (byRole[it.role] = byRole[it.role] || { count: 0, nearest_m: it.d }).count++;
    const roles = Object.keys(byRole).sort((a, b) => DR_ORDER.indexOf(a) - DR_ORDER.indexOf(b));
    return { ok: true, province: prov, lon: q.lon, lat: q.lat, bearing_deg: q.bearing_deg || 0, arc_deg: arc, distance_m: R, elevation_m: Math.round(elev), elevation_source: elevSrc,
      covered, data: dataIn, items, by_role: roles.map(r => Object.assign({ role: r }, byRole[r])), layers: used,
      note: covered ? 'Mapped features only. Confirm your target and what\'s beyond it.'
        : dataIn === 'none' ? 'No downrange data is downloaded for this arc, so buildings, roads and trails aren\'t listed. Mapped features only. Confirm your target and what\'s beyond it.'
        : 'Part of the arc is outside the downloaded downrange data, so features there aren\'t listed. Mapped features only. Confirm your target and what\'s beyond it.' };
  }

  // The mapped buildings within the danger distance, all round: the nearest and its direction, how many, and the
  // directions with none. q: { lon, lat, distance_m, arc_deg (20) }. `open`: ranges of true bearings [from, to] (whole
  // degrees, from > to when it runs through north) such that an arc of arc_deg centred on any of them holds no mapped
  // building within distance_m, so downrange() there lists none. A building blocks every bearing its outline spans.
  // It is what's mapped, never that a direction is safe: maps miss buildings, and roads and trails aren't in it.
  function buildingsAround(D, q) {
    const prov = provinceAt(D, q.lon, q.lat), pk = prov && D.packs[prov], R = q.distance_m;
    if (!pk || !(R > 0)) return { ok: false };
    const [ox, oy] = pk.proj(q.lon, q.lat), half = Math.max(2, Math.min(180, q.arc_deg || 20)) / 2, tiles = [...pk.regions.values()];
    const near = nearestBuilding(pk, q.lon, q.lat, ox, oy, R), layers = [...pk.layers.values()].filter(L => L.downrange === 'building' && L.features);
    const ring = [[ox, oy]]; for (let k = 0; k < 32; k++) { const a = k * Math.PI / 16; ring.push([ox + R * Math.sin(a), oy + R * Math.cos(a)], [ox + R / 2 * Math.sin(a), oy + R / 2 * Math.cos(a)]); }
    const covered = layers.length > 0 && ring.every(([x, y]) => tiles.some(t => inBox(t.bbox, x, y, 0)));
    const base = { ok: true, distance_m: R, arc_deg: half * 2, covered };
    if (!covered) return Object.assign(base, { count: null, nearest: null, open: [] });
    const [nx, ny] = pk.proj(q.lon, q.lat + 0.001), north = Math.atan2(nx - ox, ny - oy) / D2R;
    const blocked = new Uint8Array(360); let count = 0;
    for (const L of layers) {
      const fs = L.features, list = candidates(fs, ox - R, oy - R, ox + R, oy + R);
      for (let k = 0, n = list ? list.length : fs.length; k < n; k++) {
        const f = fs[list ? list[k] : k]; if (!inBox(f.bb, ox, oy, R)) continue;
        const inside = f.closed && inRings(f.parts, ox, oy); if (!inside && distToParts(f.parts, ox, oy, f.closed) > R) continue;
        count++; if (inside) { blocked.fill(1); continue; }
        // the outline's span, unwrapped from its first corner (a building not around the shooter spans less than 180°)
        let g0 = null, lo = 0, hi = 0;
        for (const p of f.parts) for (const [x, y] of p) { const g = Math.atan2(x - ox, y - oy) / D2R; if (g0 === null) { g0 = g; continue; } let d = g - g0; d -= 360 * Math.round(d / 360); if (d < lo) lo = d; if (d > hi) hi = d; }
        const a = Math.floor(g0 - north + lo - half), b = Math.ceil(g0 - north + hi + half);
        if (b - a >= 359) blocked.fill(1); else for (let i = a; i <= b; i++) blocked[((i % 360) + 360) % 360] = 1;
      }
    }
    const open = []; const start = blocked.indexOf(1);
    if (start < 0) open.push([0, 359]);
    else for (let i = 1, from = -1; i <= 360; i++) { const d = (start + i) % 360; if (!blocked[d]) { if (from < 0) from = d; } else if (from >= 0) { open.push([from, (d + 359) % 360]); from = -1; } }
    const n = near.nearest;
    return Object.assign(base, { count, nearest: n ? { d: n.d, bearing_deg: n.bearing_deg, dir: n.dir } : null, open });
  }

  // The state at one projected point for rules worked out once (applicable): the per-point part of evaluate, for
  // callers that check many points for one firearm and moment (field.js whereToGo). Whole-province checks (data age,
  // live feeds) are not in it: the caller reads those from one evaluate.
  // Same result as stateOf(checkPoint(...)) (test.js checks it on every rule kind), without building the checks, and it
  // stops at the first Prohibited.
  function stateAt(pk, x, y, rules) { return stateOver(pk, x, y, rules, rulesNear(pk, rules, x, y)); }
  // every rule, no plan: what the plan must always agree with (test.js and smoke_pack.js check it on every pack)
  function stateScan(pk, x, y, rules) { return stateOver(pk, x, y, rules, rules.map((r, i) => i)); }
  function stateOver(pk, x, y, rules, near) {
    let unsure = false;
    for (let ri = 0; ri < near.length; ri++) {
      const rule = rules[near[ri]], h = hit(pk, rule.where, x, y);
      if (h.missing || h.unloaded) { unsure = true; continue; }
      if (!h.ok) continue;
      if (rule.status === 'stale' || rule.effect === 'unconfirmed') { unsure = true; continue; }
      if (rule.effect !== 'prohibited') continue; // a condition doesn't change the state
      const u = unmapped(pk, rule, x, y);
      if (u.some(v => v.resolved === 'clear')) continue;
      if (u.some(v => !v.resolved)) { unsure = true; continue; }
      return 'prohibited';
    }
    if (unsure) return 'unconfirmed';
    for (const L of pk.layers.values()) { // the layer health and bylaw coverage parts of checkPoint
      if (!L.required) continue;
      if (!L.features || (L.status === 'stale' && (!L.staleRings || inRings(L.staleRings, x, y)))) return 'unconfirmed';
    }
    const J = pk.layers.get('jurisdictions');
    if (J && J.features) { const j = containing(J.features, x, y); if (j && j.coverage !== 'verified') return 'unconfirmed'; }
    return 'clear';
  }

  const api = { ENGINE_VERSION, STATE, ruleApplies, applicable, stateAt, _stateFull: (pk, x, y, rules) => stateOf(checkPoint(pk, x, y, rules)), _stateScan: stateScan, prepare, setLive, addRegion, removeRegion, downrange, buildingsAround, landClasses, dangerDistance, evaluate, provinceAt, provincesAt, coverageMask, firearmTags, project: (code, lon, lat) => { const f = projFor(code); if (!f) throw new Error(`Unknown projection ${code}`); return f(lon, lat); }, addPack, removePack, provinces: PROVS, dayOf: ymd, decodeRing, encodeRing, inRings, distToParts, byIds };
  if (typeof module !== 'undefined' && module.exports) module.exports = api; else root.Shootable = api;
})(typeof self !== 'undefined' ? self : this);
