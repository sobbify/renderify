/**
 * Points of interest: loading, validation and a small search engine.
 *
 * Everything in this file is DOM-free so it can be unit tested in Node.
 *
 * Search model
 * ------------
 * Each POI contributes weighted "fields" (name, aliases, category, room,
 * description). Fields are normalised (lower case, accents folded,
 * punctuation collapsed) and split into tokens. A query is tokenised the same
 * way and every query token must be satisfied by at least one POI token; each
 * token is scored by the strongest match kind it reaches:
 *
 *   exact      1.00   token === candidate
 *   prefix     0.85   candidate starts with token (typing in progress)
 *   substring  0.60   candidate contains token (≥ 3 chars)
 *   typo       0.55   bounded edit distance (1 for short tokens, 2 for long)
 *
 * The per-token score is multiplied by the field weight, the token scores are
 * averaged, and a whole-phrase bonus rewards queries that read like the name.
 * Ties are broken by distance from the walker when a position is supplied.
 *
 * A uniform-grid spatial hash answers "what is near me" queries used for
 * landmark-anchored directions and for marker decluttering.
 */

export interface PoiView {
  /** Where to stand (nav metres). Defaults to a free spot next to the POI. */
  at?: [number, number];
  /** Heading in nav radians (0 = +x, counter-clockwise). Defaults to facing the POI. */
  heading?: number;
}

export interface Poi {
  id: string;
  name: string;
  category: string;
  aliases: string[];
  description: string;
  room: string;
  /** Nav-frame ground position in metres. */
  position: [number, number];
  /** Marker height above the floor in metres. */
  height: number;
  view?: PoiView;
  /** 'bundle' = shipped with the capture, 'local' = tagged in this browser. */
  source: 'bundle' | 'local';
}

export interface PoiFile {
  version: number;
  capture?: string;
  pois: Partial<Poi>[];
}

export const POI_CATEGORIES = [
  'room', 'furniture', 'appliance', 'storage', 'fixture', 'exit', 'service', 'other',
] as const;

/* ------------------------------------------------------------------ text */

/** Lower-case, fold accents, keep [a-z0-9], collapse everything else to one space. */
export function normalizeText(s: string): string {
  return s
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

export function tokenize(s: string): string[] {
  const n = normalizeText(s);
  return n ? n.split(' ') : [];
}

export function slugify(s: string): string {
  return normalizeText(s).replace(/ /g, '-').slice(0, 48) || 'poi';
}

/**
 * Optimal-string-alignment distance (insert / delete / substitute / swap of
 * neighbours) with an early exit once every cell in a row exceeds `limit`.
 * Returns `limit + 1` when the true distance is larger than `limit`.
 */
export function boundedEditDistance(a: string, b: string, limit: number): number {
  if (a === b) return 0;
  if (Math.abs(a.length - b.length) > limit) return limit + 1;
  const n = a.length, m = b.length;
  if (!n) return m <= limit ? m : limit + 1;
  if (!m) return n <= limit ? n : limit + 1;
  let prev2 = new Array<number>(m + 1).fill(0);
  let prev = new Array<number>(m + 1);
  let cur = new Array<number>(m + 1);
  for (let j = 0; j <= m; j++) prev[j] = j;
  for (let i = 1; i <= n; i++) {
    cur[0] = i;
    let rowMin = cur[0];
    for (let j = 1; j <= m; j++) {
      const cost = a.charCodeAt(i - 1) === b.charCodeAt(j - 1) ? 0 : 1;
      let v = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + cost);
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) {
        v = Math.min(v, prev2[j - 2] + 1);
      }
      cur[j] = v;
      if (v < rowMin) rowMin = v;
    }
    if (rowMin > limit) return limit + 1;
    [prev2, prev, cur] = [prev, cur, prev2];
  }
  return prev[m] <= limit ? prev[m] : limit + 1;
}

/** Typos tolerated for a query token of this length. */
export function typoBudget(len: number): number {
  if (len <= 3) return 0;
  if (len <= 6) return 1;
  return 2;
}

/* ------------------------------------------------------------ validation */

function asPoint(v: unknown): [number, number] | null {
  if (!Array.isArray(v) || v.length < 2) return null;
  const x = Number(v[0]), y = Number(v[1]);
  return Number.isFinite(x) && Number.isFinite(y) ? [x, y] : null;
}

function asStrings(v: unknown): string[] {
  if (!Array.isArray(v)) return [];
  return v.filter((s): s is string => typeof s === 'string' && s.trim().length > 0).map((s) => s.trim());
}

/** Coerce untrusted JSON into a Poi, or return null if it is unusable. */
export function coercePoi(raw: unknown, source: Poi['source'] = 'bundle'): Poi | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  const name = typeof r.name === 'string' ? r.name.trim() : '';
  const position = asPoint(r.position);
  if (!name || !position) return null;
  const category = typeof r.category === 'string' && r.category.trim() ? r.category.trim().toLowerCase() : 'other';
  const height = Number(r.height);
  let view: PoiView | undefined;
  if (r.view && typeof r.view === 'object') {
    const v = r.view as Record<string, unknown>;
    const at = asPoint(v.at);
    const heading = Number(v.heading);
    view = {};
    if (at) view.at = at;
    if (Number.isFinite(heading)) view.heading = heading;
    if (!view.at && view.heading === undefined) view = undefined;
  }
  return {
    id: typeof r.id === 'string' && r.id.trim() ? r.id.trim() : slugify(name),
    name,
    category,
    aliases: asStrings(r.aliases),
    description: typeof r.description === 'string' ? r.description.trim() : '',
    room: typeof r.room === 'string' ? r.room.trim() : '',
    position,
    height: Number.isFinite(height) && height > 0 ? Math.min(height, 3) : 1.2,
    view,
    source,
  };
}

/** Parse a pois.json document. Duplicate ids get a numeric suffix. */
export function parsePoiFile(doc: unknown, source: Poi['source'] = 'bundle'): Poi[] {
  const list = Array.isArray(doc) ? doc : (doc as PoiFile | null)?.pois;
  if (!Array.isArray(list)) return [];
  const seen = new Set<string>();
  const out: Poi[] = [];
  for (const raw of list) {
    const poi = coercePoi(raw, source);
    if (!poi) continue;
    let id = poi.id, k = 2;
    while (seen.has(id)) id = `${poi.id}-${k++}`;
    poi.id = id;
    seen.add(id);
    out.push(poi);
  }
  return out;
}

export async function loadPois(base: string): Promise<Poi[]> {
  try {
    const res = await fetch(`${base}/pois.json`);
    if (!res.ok) return [];
    return parsePoiFile(await res.json(), 'bundle');
  } catch {
    return [];
  }
}

export function serializePois(pois: Poi[], capture?: string): string {
  const doc = {
    version: 1,
    capture,
    pois: pois.map(({ source: _source, ...p }) => p),
  };
  return JSON.stringify(doc, null, 2) + '\n';
}

/* ----------------------------------------------------------- spatial hash */

export class SpatialHash<T extends { position: [number, number] }> {
  private cells = new Map<string, T[]>();

  constructor(private readonly size = 1) {}

  private key(cx: number, cy: number): string { return `${cx},${cy}`; }

  insert(item: T): void {
    const k = this.key(Math.floor(item.position[0] / this.size), Math.floor(item.position[1] / this.size));
    const bucket = this.cells.get(k);
    if (bucket) bucket.push(item);
    else this.cells.set(k, [item]);
  }

  remove(item: T): void {
    const k = this.key(Math.floor(item.position[0] / this.size), Math.floor(item.position[1] / this.size));
    const bucket = this.cells.get(k);
    if (!bucket) return;
    const i = bucket.indexOf(item);
    if (i >= 0) bucket.splice(i, 1);
    if (!bucket.length) this.cells.delete(k);
  }

  /** Items within `radius` metres, nearest first. */
  within(x: number, y: number, radius: number): { item: T; distance: number }[] {
    const r = Math.ceil(radius / this.size);
    const cx = Math.floor(x / this.size), cy = Math.floor(y / this.size);
    const out: { item: T; distance: number }[] = [];
    for (let dy = -r; dy <= r; dy++) {
      for (let dx = -r; dx <= r; dx++) {
        const bucket = this.cells.get(this.key(cx + dx, cy + dy));
        if (!bucket) continue;
        for (const item of bucket) {
          const d = Math.hypot(item.position[0] - x, item.position[1] - y);
          if (d <= radius) out.push({ item, distance: d });
        }
      }
    }
    return out.sort((a, b) => a.distance - b.distance);
  }

  /** Nearest item, expanding rings until something is found or `maxRadius` is hit. */
  nearest(x: number, y: number, maxRadius = 50): { item: T; distance: number } | null {
    for (let radius = this.size; radius <= maxRadius + this.size; radius *= 2) {
      const hits = this.within(x, y, Math.min(radius, maxRadius));
      if (hits.length) return hits[0];
      if (radius >= maxRadius) break;
    }
    return null;
  }
}

/* --------------------------------------------------------------- search */

export type MatchKind = 'exact' | 'prefix' | 'substring' | 'typo';

export interface SearchHit {
  poi: Poi;
  score: number;
  /** Strongest match kind among the query tokens. */
  kind: MatchKind;
  /** Which field produced the strongest match. */
  field: FieldName;
  distance?: number;
}

type FieldName = 'name' | 'alias' | 'category' | 'room' | 'description';

const FIELD_WEIGHT: Record<FieldName, number> = {
  name: 1, alias: 0.92, category: 0.7, room: 0.62, description: 0.4,
};
const KIND_SCORE: Record<MatchKind, number> = {
  exact: 1, prefix: 0.85, substring: 0.6, typo: 0.55,
};
const KIND_RANK: Record<MatchKind, number> = { exact: 3, prefix: 2, substring: 1, typo: 0 };

interface Posting { poi: number; field: FieldName }

export class PoiIndex {
  private pois: Poi[] = [];
  private postings = new Map<string, Posting[]>();
  private names: string[] = [];
  readonly spatial = new SpatialHash<Poi>(1);

  constructor(pois: Poi[] = []) {
    for (const p of pois) this.add(p);
  }

  get all(): readonly Poi[] { return this.pois.filter(Boolean); }

  get(id: string): Poi | undefined { return this.pois.find((p) => p && p.id === id); }

  add(poi: Poi): void {
    const i = this.pois.length;
    this.pois.push(poi);
    this.names.push(normalizeText(poi.name));
    this.spatial.insert(poi);
    const fields: [FieldName, string][] = [
      ['name', poi.name],
      ...poi.aliases.map((a): [FieldName, string] => ['alias', a]),
      ['category', poi.category],
      ['room', poi.room],
      ['description', poi.description],
    ];
    for (const [field, text] of fields) {
      for (const tok of new Set(tokenize(text))) {
        const list = this.postings.get(tok);
        const entry = { poi: i, field };
        if (list) list.push(entry);
        else this.postings.set(tok, [entry]);
      }
    }
  }

  remove(id: string): boolean {
    const i = this.pois.findIndex((p) => p && p.id === id);
    if (i < 0) return false;
    this.spatial.remove(this.pois[i]);
    // Leave a hole so posting indices stay valid; holes are skipped everywhere.
    (this.pois as (Poi | undefined)[])[i] = undefined;
    for (const [tok, list] of this.postings) {
      const kept = list.filter((p) => p.poi !== i);
      if (kept.length) this.postings.set(tok, kept);
      else this.postings.delete(tok);
    }
    return true;
  }

  /** Candidate vocabulary tokens for one query token, with match kind. */
  private expand(q: string): { tok: string; kind: MatchKind }[] {
    const out: { tok: string; kind: MatchKind }[] = [];
    const budget = typoBudget(q.length);
    for (const tok of this.postings.keys()) {
      if (tok === q) out.push({ tok, kind: 'exact' });
      else if (tok.startsWith(q)) out.push({ tok, kind: 'prefix' });
      else if (q.length >= 3 && tok.includes(q)) out.push({ tok, kind: 'substring' });
      else if (budget > 0) {
        // Compare against the token and, for prefixes being typed, its head.
        const head = tok.slice(0, q.length);
        const d = Math.min(
          boundedEditDistance(q, tok, budget),
          tok.length > q.length ? boundedEditDistance(q, head, budget) + 0.5 : Infinity,
        );
        if (d <= budget) out.push({ tok, kind: 'typo' });
      }
    }
    return out;
  }

  search(query: string, opts: { near?: [number, number]; limit?: number } = {}): SearchHit[] {
    const limit = opts.limit ?? 8;
    const qTokens = tokenize(query);
    const live = this.pois.filter(Boolean);
    if (!qTokens.length) {
      // Empty query: list everything, nearest first when we know where we are.
      return live
        .map((poi) => ({
          poi, score: 0, kind: 'exact' as MatchKind, field: 'name' as FieldName,
          distance: opts.near ? Math.hypot(poi.position[0] - opts.near[0], poi.position[1] - opts.near[1]) : undefined,
        }))
        .sort((a, b) => (a.distance ?? 0) - (b.distance ?? 0) || a.poi.name.localeCompare(b.poi.name))
        .slice(0, limit);
    }

    // best[poiIndex][queryTokenIndex] = { score, kind, field }
    const best = new Map<number, ({ score: number; kind: MatchKind; field: FieldName } | undefined)[]>();
    qTokens.forEach((q, qi) => {
      for (const { tok, kind } of this.expand(q)) {
        let base = KIND_SCORE[kind];
        if (kind === 'prefix') base *= 0.75 + 0.25 * (q.length / tok.length);
        for (const { poi, field } of this.postings.get(tok) ?? []) {
          const s = base * FIELD_WEIGHT[field];
          let row = best.get(poi);
          if (!row) { row = new Array(qTokens.length); best.set(poi, row); }
          const prev = row[qi];
          if (!prev || s > prev.score) row[qi] = { score: s, kind, field };
        }
      }
    });

    const qPhrase = qTokens.join(' ');
    const hits: SearchHit[] = [];
    for (const [i, row] of best) {
      const poi = this.pois[i];
      if (!poi) continue;
      let matched = 0, total = 0;
      let top: { score: number; kind: MatchKind; field: FieldName } | undefined;
      for (const cell of row) {
        if (!cell) continue;
        matched++;
        total += cell.score;
        if (!top || KIND_RANK[cell.kind] > KIND_RANK[top.kind] ||
            (cell.kind === top.kind && cell.score > top.score)) top = cell;
      }
      // Every query word has to land somewhere (typos included).
      if (matched < qTokens.length || !top) continue;
      let score = total / qTokens.length;
      const name = this.names[i];
      if (name === qPhrase) score += 0.5;
      else if (name.startsWith(qPhrase)) score += 0.3;
      else if (name.includes(qPhrase)) score += 0.15;
      const distance = opts.near
        ? Math.hypot(poi.position[0] - opts.near[0], poi.position[1] - opts.near[1])
        : undefined;
      hits.push({ poi, score, kind: top.kind, field: top.field, distance });
    }
    hits.sort((a, b) =>
      b.score - a.score ||
      (a.distance ?? 0) - (b.distance ?? 0) ||
      a.poi.name.localeCompare(b.poi.name));
    return hits.slice(0, limit);
  }

  /** Nearest POI to a point, optionally ignoring some ids. */
  nearest(x: number, y: number, radius: number, exclude: Set<string> = new Set()): { poi: Poi; distance: number } | null {
    for (const { item, distance } of this.spatial.within(x, y, radius)) {
      if (!exclude.has(item.id)) return { poi: item, distance };
    }
    return null;
  }
}
