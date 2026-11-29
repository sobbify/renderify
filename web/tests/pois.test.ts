import { describe, expect, it } from 'vitest';
import {
  PoiIndex, SpatialHash, boundedEditDistance, coercePoi, normalizeText, parsePoiFile,
  serializePois, slugify, tokenize, typoBudget, type Poi,
} from '../src/pois';

const P = (name: string, x: number, y: number, extra: Partial<Poi> = {}): Poi => ({
  id: slugify(name), name, category: 'other', aliases: [], description: '', room: '',
  position: [x, y], height: 1.2, source: 'bundle', ...extra,
});

const sample = (): Poi[] => [
  P('Wooden Wardrobe', 1, 1, { category: 'storage', aliases: ['closet', 'almirah'], room: 'Bedroom' }),
  P('Refrigerator', 4, 0, { category: 'appliance', aliases: ['fridge'], room: 'Kitchen' }),
  P('Study Desk', -2, 3, { category: 'furniture', room: 'Study', description: 'oak desk by the window' }),
  P('Front Door', 0, -4, { category: 'exit', aliases: ['entrance', 'main door'] }),
  P('Kitchen Sink', 5, 1, { category: 'fixture', room: 'Kitchen' }),
  P('Bedroom Mirror', 1.5, 2, { category: 'fixture', room: 'Bedroom' }),
];

describe('text helpers', () => {
  it('normalises accents, case and punctuation', () => {
    expect(normalizeText('  Café — Déjà-Vu!! ')).toBe('cafe deja vu');
    expect(tokenize("Kid's   room #2")).toEqual(['kid', 's', 'room', '2']);
    expect(tokenize('')).toEqual([]);
  });

  it('slugifies', () => {
    expect(slugify('Wooden Wardrobe')).toBe('wooden-wardrobe');
    expect(slugify('***')).toBe('poi');
  });

  it('bounded edit distance handles swaps and early exits', () => {
    expect(boundedEditDistance('wardrobe', 'wardrobe', 2)).toBe(0);
    expect(boundedEditDistance('wardobe', 'wardrobe', 2)).toBe(1);   // deletion
    expect(boundedEditDistance('fridge', 'firdge', 2)).toBe(1);      // adjacent swap
    expect(boundedEditDistance('desk', 'sink', 1)).toBe(2);          // exceeds -> limit+1
    expect(boundedEditDistance('a', 'abcdef', 2)).toBe(3);
    expect(boundedEditDistance('', 'ab', 2)).toBe(2);
  });

  it('allows more typos for longer words', () => {
    expect(typoBudget(3)).toBe(0);
    expect(typoBudget(5)).toBe(1);
    expect(typoBudget(9)).toBe(2);
  });
});

describe('validation', () => {
  it('rejects entries without a name or position', () => {
    expect(coercePoi({ name: 'x' })).toBeNull();
    expect(coercePoi({ position: [0, 0] })).toBeNull();
    expect(coercePoi({ name: 'x', position: ['a', 1] })).toBeNull();
    expect(coercePoi(null)).toBeNull();
  });

  it('fills defaults and clamps height', () => {
    const p = coercePoi({ name: 'Lamp', position: [1, 2], height: 99 })!;
    expect(p.id).toBe('lamp');
    expect(p.category).toBe('other');
    expect(p.height).toBe(3);
    expect(p.aliases).toEqual([]);
  });

  it('keeps a usable view and drops an empty one', () => {
    expect(coercePoi({ name: 'A', position: [0, 0], view: { at: [1, 1] } })!.view).toEqual({ at: [1, 1] });
    expect(coercePoi({ name: 'A', position: [0, 0], view: { at: 'x' } })!.view).toBeUndefined();
  });

  it('de-duplicates ids when parsing a file', () => {
    const list = parsePoiFile({ pois: [{ name: 'Sofa', position: [0, 0] }, { name: 'Sofa', position: [1, 0] }] });
    expect(list.map((p) => p.id)).toEqual(['sofa', 'sofa-2']);
  });

  it('accepts a bare list and ignores junk', () => {
    expect(parsePoiFile([{ name: 'A', position: [0, 0] }, 42, 'x'])).toHaveLength(1);
    expect(parsePoiFile({ nope: true })).toEqual([]);
  });

  it('round-trips through serialisation without the source field', () => {
    const text = serializePois(sample(), 'home');
    const doc = JSON.parse(text);
    expect(doc.capture).toBe('home');
    expect(doc.pois[0].source).toBeUndefined();
    expect(parsePoiFile(doc, 'local').map((p) => p.name)).toEqual(sample().map((p) => p.name));
  });
});

describe('search', () => {
  const idx = new PoiIndex(sample());

  it('finds exact names first', () => {
    const hits = idx.search('refrigerator');
    expect(hits[0].poi.name).toBe('Refrigerator');
    expect(hits[0].kind).toBe('exact');
  });

  it('matches aliases', () => {
    expect(idx.search('fridge')[0].poi.name).toBe('Refrigerator');
    expect(idx.search('almirah')[0].poi.name).toBe('Wooden Wardrobe');
  });

  it('matches while typing (prefix)', () => {
    const hits = idx.search('ward');
    expect(hits[0].poi.name).toBe('Wooden Wardrobe');
    expect(hits[0].kind).toBe('prefix');
  });

  it('tolerates typos', () => {
    expect(idx.search('wardobe')[0].poi.name).toBe('Wooden Wardrobe');
    expect(idx.search('refrigirator')[0].poi.name).toBe('Refrigerator');
    expect(idx.search('frdige')[0].poi.name).toBe('Refrigerator');
  });

  it('matches inside words (substring)', () => {
    expect(idx.search('robe')[0].poi.name).toBe('Wooden Wardrobe');
  });

  it('searches by category and room', () => {
    const kitchen = idx.search('kitchen').map((h) => h.poi.name);
    expect(kitchen).toEqual(expect.arrayContaining(['Refrigerator', 'Kitchen Sink']));
    expect(kitchen[0]).toBe('Kitchen Sink');               // name beats room
    expect(idx.search('exit')[0].poi.name).toBe('Front Door');
  });

  it('requires every word to match', () => {
    const hits = idx.search('bedroom mirror');
    expect(hits[0].poi.name).toBe('Bedroom Mirror');
    expect(hits.find((h) => h.poi.name === 'Wooden Wardrobe')).toBeUndefined();
  });

  it('uses descriptions with lower weight', () => {
    expect(idx.search('oak')[0].poi.name).toBe('Study Desk');
  });

  it('breaks ties by distance from the walker', () => {
    const near0 = idx.search('fixture', { near: [5, 1] }).map((h) => h.poi.name);
    const near1 = idx.search('fixture', { near: [1.5, 2] }).map((h) => h.poi.name);
    expect(near0[0]).toBe('Kitchen Sink');
    expect(near1[0]).toBe('Bedroom Mirror');
  });

  it('lists everything nearest-first for an empty query', () => {
    const hits = idx.search('', { near: [0, -4], limit: 3 });
    expect(hits[0].poi.name).toBe('Front Door');
    expect(hits).toHaveLength(3);
  });

  it('returns nothing for nonsense', () => {
    expect(idx.search('zzqx')).toEqual([]);
  });

  it('supports adding and removing at runtime', () => {
    const i2 = new PoiIndex(sample());
    i2.add(P('Shoe Rack', 0, -3.5, { source: 'local' }));
    expect(i2.search('shoe')[0].poi.name).toBe('Shoe Rack');
    expect(i2.remove('shoe-rack')).toBe(true);
    expect(i2.search('shoe')).toEqual([]);
    expect(i2.all).toHaveLength(6);
    expect(i2.remove('missing')).toBe(false);
    // other entries keep working after a removal
    expect(i2.search('fridge')[0].poi.name).toBe('Refrigerator');
  });

  it('answers nearest-point queries with exclusions', () => {
    expect(idx.nearest(1.1, 1.1, 2)!.poi.name).toBe('Wooden Wardrobe');
    expect(idx.nearest(1.1, 1.1, 2, new Set(['wooden-wardrobe']))!.poi.name).toBe('Bedroom Mirror');
    expect(idx.nearest(50, 50, 2)).toBeNull();
  });
});

describe('spatial hash', () => {
  it('returns items within a radius, nearest first', () => {
    const h = new SpatialHash<{ position: [number, number]; id: number }>(1);
    for (let i = 0; i < 20; i++) h.insert({ position: [i * 0.5, 0], id: i });
    const hits = h.within(2.1, 0, 0.65);
    expect(hits.map((x) => x.item.id)).toEqual([4, 5, 3]);
    expect(h.nearest(100, 0, 5)).toBeNull();
    expect(h.nearest(9.6, 0)!.item.id).toBe(19);
  });

  it('handles negative coordinates and removal', () => {
    const h = new SpatialHash<{ position: [number, number] }>(1);
    const a = { position: [-0.4, -0.4] as [number, number] };
    h.insert(a);
    expect(h.within(-0.5, -0.5, 0.2)).toHaveLength(1);
    h.remove(a);
    expect(h.within(-0.5, -0.5, 0.2)).toHaveLength(0);
  });
});

import { parseCatalogue } from '../src/spaces';
describe('space catalogue', () => {
  it('keeps safe ids and falls back to the id as label', () => {
    expect(parseCatalogue({ examples: [
      { id: 'home', label: 'Home' }, { id: 'lab-2' }, { id: '../evil' }, { label: 'no id' }, null,
    ] })).toEqual([{ id: 'home', label: 'Home' }, { id: 'lab-2', label: 'lab-2' }]);
    expect(parseCatalogue(null)).toEqual([]);
  });
});
