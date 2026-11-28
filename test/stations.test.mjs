import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

import { ASSUMED, layerNotices, parseCsv, readStations, stationBand, stationFrequencies, stationKind, stationLabel, stationLayers } from '../js/stations.js';

const sheet = readFileSync(new URL('../data/stations.csv', import.meta.url), 'utf8');

test('the real stations sheet reads without problems', () => {
  const { stations, problems } = readStations(sheet);
  assert.deepEqual(problems, []);
  assert.ok(stations.length >= 9);
  for (const s of stations) {
    assert.ok(s.lat > 60 && s.lat < 90 && s.lon > -180 && s.lon < 180, `${s.id} position`);
    if (s.layer.startsWith('ira')) assert.ok(s.outputMHz > 0, `${s.id} output frequency`);
    assert.ok(s.type, `${s.id} type`);
    assert.ok(s.powerW > 0 && s.heightM >= 0, `${s.id} figures`);
  }
  assert.equal(new Set(stations.map((s) => s.id.toLowerCase())).size, stations.length, 'ids are unique');
});

test('the ÍRA layer holds the nine repeaters, named with their type', () => {
  const { stations } = readStations(sheet);
  const [ira] = stationLayers(stations);
  assert.equal(ira.id, 'ira');
  assert.equal(ira.name, 'ÍRA repeaters');
  assert.equal(ira.stations.length, 9);
  const byId = Object.fromEntries(stations.map((s) => [s.id, s]));
  assert.equal(stationLabel(byId.TF3RPB), 'TF3RPB Bláfjöll · 2 m FM');
  assert.equal(stationLabel(byId.TF3RPI), 'TF3RPI Bláfjöll · 70 cm D-STAR');
  assert.equal(stationLabel(byId.TF3DMR), 'TF3DMR Skeljanes · 70 cm DMR');
  assert.equal(stationLabel(byId.TF3RVK), 'TF3RVK Perlan · 70 cm FM');
  assert.equal(stationFrequencies(byId.TF3RPB), 'Listen 145.650 MHz · transmit 145.050 MHz (−0.6) · tone 88.5');
  assert.equal(stationFrequencies(byId.TF3DMR), 'Listen 439.850 MHz · transmit 434.850 MHz (−5) · code CC1');
  assert.equal(byId.TF3RPK, undefined, 'the repeater that is off the air is not shown');
});

test('the 4x4 and SAR layers: every site on the October 2025 maps, and no frequencies', () => {
  const { stations } = readStations(sheet);
  const byLayer = Object.fromEntries(stationLayers(stations).map((l) => [l.id, l]));
  assert.equal(byLayer.f4x4.name, '4x4 club repeaters');
  assert.equal(byLayer.f4x4.stations.length, 11);
  assert.equal(byLayer.sar.name, 'SAR repeaters');
  assert.equal(byLayer.sar.stations.length, 35, 'the 8 marked inactive are in the sheet but not shown');
  const byId = Object.fromEntries(stations.map((s) => [s.id, s]));
  assert.equal(stationLabel(byId['4x4-Strútur']), 'Rás 44 Strútur · VHF');
  assert.equal(byId['4x4-Strútur'].heightM, 7);
  assert.equal(byId['SAR-Gufuskálar'].heightM, 412);
  assert.equal(byId['SAR-Bláfjöll'].callsign, 'Rás 1');
  assert.equal(byId['SAR-Oddsskarð'], undefined, 'inactive on the map');
  // The clubs do not publish their frequencies, so the sheet must not either: no frequency or tone on these lines, shown or not.
  const rows = parseCsv(sheet);
  const header = rows[0].map((h) => h.trim().toLowerCase());
  const col = (name) => header.indexOf(name);
  for (const row of rows.slice(1).filter((r) => ['f4x4', 'sar'].includes(r[col('layer')]))) {
    for (const name of ['output_mhz', 'input_mhz', 'tone']) assert.equal(row[col(name)] ?? '', '', `${row[col('name')]}: ${name} must stay empty`);
    assert.doesNotMatch(row.join(' '), /\d{3}[.,]\d{2,3}\s*(MHz)?/i, `${row[col('name')]}: no frequency in the text`);
  }
});

test('the ÍRA APRS layer: five on 144.800; off-air ones and the one with no usable position kept off the map', () => {
  const { stations, problems } = readStations(sheet);
  assert.deepEqual(problems, []);
  const aprs = stationLayers(stations).find((l) => l.id === 'ira-aprs');
  assert.equal(aprs.name, 'ÍRA APRS');
  assert.equal(aprs.stations.length, 5);
  for (const s of aprs.stations) assert.equal(s.outputMHz, 144.8);
  const byId = Object.fromEntries(stations.map((s) => [s.id, s]));
  assert.equal(stationLabel(byId.TF1APA), 'TF1APA Búrfell · 2 m APRS');
  assert.equal(byId['TF1SS-1'], undefined);
  assert.equal(byId.TF1APB, undefined, 'Reynisfjall is no longer active');
  assert.equal(byId.TF3RPF, undefined, 'not heard on aprs.fi');
  assert.equal(byId.TF8APA, undefined, 'not heard on aprs.fi');
});

test('the notices follow the layers that are on: the general one, then each layer\'s rule once', () => {
  assert.deepEqual(layerNotices([]), []);
  assert.deepEqual(layerNotices(['ira']), ['notice.data', 'notice.amateur']);
  assert.deepEqual(layerNotices(new Set(['ira', 'ira-aprs'])), ['notice.data', 'notice.amateur']);
  assert.deepEqual(layerNotices(['sar', 'f4x4', 'ira-aprs']), ['notice.data', 'notice.sar', 'notice.f4x4', 'notice.amateur']);
  assert.deepEqual(layerNotices(['meshcore']), ['notice.data'], 'a layer with no rule of its own still gets the general notice');
});

test('figures missing from the sheet are filled in and flagged as assumed', () => {
  const { stations } = readStations(sheet);
  const byId = Object.fromEntries(stations.map((s) => [s.id, s]));
  assert.equal(byId.TF1RPE.powerW, 30);
  assert.deepEqual(byId.TF1RPE.assumed, ['gainDbi', 'heightM']);
  assert.equal(byId.TF1RPE.gainDbi, ASSUMED.gainDbi);
  assert.equal(byId.TF1RPE.heightM, ASSUMED.heightM);
  assert.deepEqual(byId.TF5RPG.assumed, ['powerW', 'gainDbi', 'heightM']);
  assert.equal(byId.TF3RVK.gainDbi, 2);
  assert.deepEqual(byId.TF3RVK.assumed, ['heightM']);
});

test('a station goes to the band nearest its frequency', () => {
  assert.deepEqual(stationBand({ inputMHz: 145.05, outputMHz: 145.65 }), { band: '2m', exact: true, frequency: 145.05 });
  assert.equal(stationBand({ inputMHz: 434.95, outputMHz: 439.95 }).band, '70cm');
  const odd = stationBand({ inputMHz: null, outputMHz: 150.5 });
  assert.equal(odd.exact, false);
  assert.equal(odd.frequency, 150.5);
  assert.equal(stationKind({ outputMHz: 150.5, inputMHz: null, type: 'FM' }), '151 MHz FM');
});

test('a sheet saved by a spreadsheet in Iceland still reads: semicolons, decimal commas, quotes', () => {
  const text = '﻿layer;show;callsign;name;type;output_mhz;lat;lon;height_m;notes\r\nsar;já;Rás 1;"Fell; efra";FM;150,5;64,5;-19,25;12,5;"sagt ""gott"""\r\nsar;no;X;Y;FM;1;1;1;;\r\n';
  assert.equal(parseCsv(text)[1][3], 'Fell; efra');
  const { stations, problems } = readStations(text);
  assert.deepEqual(problems, []);
  assert.equal(stations.length, 1);
  const [s] = stations;
  assert.equal(s.lat, 64.5);
  assert.equal(s.lon, -19.25);
  assert.equal(s.outputMHz, 150.5);
  assert.equal(s.heightM, 12.5);
  assert.equal(s.notes, 'sagt "gott"');
  assert.equal(s.id, 'Rás-1');
  assert.equal(stationLayers(stations)[0].name, 'SAR repeaters');
});

test('a shown station without a position is reported, not shown', () => {
  const { stations, problems } = readStations('layer,show,callsign,name,lat,lon,output_mhz\nira,yes,TF0XX,Nowhere,,,abc\nnew,yes,A1,Here,64,-20,145.5\n');
  assert.equal(stations.length, 1);
  assert.equal(stationLayers(stations)[0].name, 'new');
  assert.equal(problems.length, 1);
  assert.match(problems[0], /TF0XX Nowhere \(line 2\) has no usable position/);
});
