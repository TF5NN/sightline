import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  foldPlace,
  formatPlaceKind,
  parseDirectLocation,
  parseShard,
  relativeWhere,
  searchPlaces,
  shardKey,
} from '../js/places.js';

test('foldPlace and shardKey handle Icelandic characters and ASCII equivalents identically', () => {
  assert.equal(foldPlace('Öræfajökull'), 'oraefajokull');
  assert.equal(foldPlace('Þverfellshorn'), 'thverfellshorn');
  assert.equal(foldPlace('Vaðlaheiði'), 'vadlaheidi');
  assert.equal(shardKey('Þverfellshorn'), 't');
  assert.equal(shardKey('thverfellshorn'), 't');
  assert.equal(shardKey('Öræfajökull'), 'o');
  assert.equal(shardKey('orafajokull'), 'o');
  assert.equal(shardKey('Ægissíða'), 'a');
  assert.equal(shardKey('123'), '_');
});

test('parseDirectLocation reads lat/lon pairs and Maidenhead grid locators', () => {
  const c = parseDirectLocation('64.43015, -16.70963');
  assert.equal(c.source, 'direct');
  assert.equal(c.kind, 'coords');
  assert.ok(Math.abs(c.lat - 64.43015) < 1e-6 && Math.abs(c.lon - -16.70963) < 1e-6);

  const g6 = parseDirectLocation('HP94ad');
  assert.equal(g6.source, 'direct');
  assert.equal(g6.kind, 'grid');
  assert.equal(g6.name, 'HP94ad');
  assert.ok(Math.abs(g6.lat - 64.1458) < 0.01 && Math.abs(g6.lon - -21.9583) < 0.02);

  const g4 = parseDirectLocation('ip14');
  assert.equal(g4.name, 'IP14');
  assert.ok(g4.lat > 64 && g4.lat < 65 && g4.lon > -18 && g4.lon < -16);

  assert.equal(parseDirectLocation('Hatta'), null);
  assert.equal(parseDirectLocation('99, -20'), null);
});

test('real IS 50V shards find Hatta, Esja, Þverfellshorn and snap to OSM peaks when available', () => {
  const hShard = parseShard(readFileSync(new URL('../data/places/h.tsv', import.meta.url), 'utf8'));
  const osmShard = parseShard(readFileSync(new URL('../data/places/osm.tsv', import.meta.url), 'utf8'));
  const hatta = searchPlaces({ query: 'hatta', entries: hShard, osmEntries: osmShard });
  assert.equal(hatta[0].name, 'Hatta');
  assert.equal(hatta[0].kind, 'fjall');
  // Snapped dead onto OSM's ▲ Hatta 515 m node, with elevation attached and no duplicate row.
  assert.ok(Math.abs(hatta[0].lat - 63.44069) < 0.0001 && Math.abs(hatta[0].lon - -19.00787) < 0.0001);
  assert.equal(hatta[0].ele, 515);
  assert.equal(hatta.filter((x) => x.name === 'Hatta').length, 1);

  const tShard = parseShard(readFileSync(new URL('../data/places/t.tsv', import.meta.url), 'utf8'));
  const thver = searchPlaces({ query: 'thverfellshorn', entries: tShard, osmEntries: osmShard });
  assert.equal(thver[0].name, 'Þverfellshorn');
  assert.equal(thver[0].ele, 840);

  const bShard = parseShard(readFileSync(new URL('../data/places/b.tsv', import.meta.url), 'utf8'));
  const nearRvk = searchPlaces({ query: 'burfell', entries: bShard, center: { lat: 64.05, lon: -21.8 } });
  assert.ok(nearRvk.length >= 5);
  assert.equal(nearRvk[0].name, 'Búrfell');

  // Stations from stations.csv appear alongside places.
  const withStation = searchPlaces({
    query: 'TF3RPB',
    entries: tShard,
    stations: [{ id: 'TF3RPB', callsign: 'TF3RPB', name: 'Bláfjöll', lat: 63.976, lon: -21.635 }],
  });
  assert.equal(withStation[0].source, 'station');
  assert.equal(withStation[0].name, 'TF3RPB Bláfjöll');
});

test('formatPlaceKind translates common feature types and relativeWhere reports distance & bearing', () => {
  assert.equal(formatPlaceKind('fjall', 'en'), 'mountain');
  assert.equal(formatPlaceKind('fjall', 'is'), 'fjall');
  assert.equal(formatPlaceKind('byggðarkjarni', 'en'), 'town');
  const rel = relativeWhere({ lat: 64.15, lon: -21.94 }, { lat: 64.26, lon: -21.65 });
  assert.ok(rel.km > 15 && rel.km < 22);
  assert.equal(rel.compass, 'NE');
});
