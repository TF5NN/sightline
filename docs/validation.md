# How close is Sightline? Checks against real links

Sightline's verdict is an estimate from a simple model. This page records every
time the model has been compared with what actually happened on the air, what
was found, and what was changed because of it. Newest first.

Short version, as of 21 December 2026:

- **Terrain (does a mountain block the path?): good.** In the one large check,
  every pair the model said could not work was indeed never heard.
- **Agreement with ITU-R P.1812-8 across 11 Icelandic paths: very close.**
  After adding ITU-R P.1812-6 Delta-Bullington spherical-Earth diffraction
  (commit `16dd81d`), Sightline tracks the full official `Py1812` reference
  implementation with a median difference of +0.4 dB (7 of 11 paths within
  0.4 dB), and sits slightly conservative (+2 to +4 dB on multi-ridge paths,
  +11 dB at 180 km over sea where troposcatter is omitted).
- **Link margin on blocked paths in town at 868 MHz: too optimistic**, by very
  roughly 16 dB in the one check so far. Part of that is radio noise in town,
  which the model does not know about; part is that the stations' antennas and
  heights were guessed.
- Two on-air checks plus one reference-model cross-check is still early days.
  The verdict bands (20 / 10 / 0 dB) are a starting proposal.

---

## Check 3: eleven Icelandic paths against ITU-R P.1812-8 and Longley-Rice ITM (21 December 2026)

**Purpose:** verify the ITU-R P.1812-6 Delta-Bullington upgrade (commit
`16dd81d`, which added smooth spherical-Earth diffraction beyond the radio
horizon) against two independent reference propagation engines on identical
Icelandic terrain profiles, and decide whether a non-zero default cable loss
is needed.

### What was compared

Eleven paths across Iceland spanning 2 m (145.5 MHz), 70 cm (433.5 MHz), and
868 MHz (869.618 MHz), from 5.7 km to 180.4 km: clear/grazing near-LOS paths,
open ocean near and well beyond the radio horizon, the Check 1 Bláfjöll–Vík
mountain path, multi-ridge highlands, a long coastal sea path, and a short
obstructed urban ridge.

To isolate propagation maths from DEM differences, all three models were fed
the **exact same** 401-point uniform elevation profiles sampled from
`tf5nn.github.io/terrain/v1/` (`detail` 10 m for the 5.7 km urban path, `near`
40 m for all longer paths):

| Model | Configuration |
|---|---|
| **Sightline** | `js/radio.js` (`linkEstimate`, commit `16dd81d`), $k = 4/3$, vertical polarisation |
| **ITU-R P.1812-8 (`Py1812`)** | Official Python reference (`eeveetza/Py1812`), `p = 50%` time, `pL = 50%` locations, `DN = 39.25` ($k = 4/3$), `N0 = 315`, bare terrain (`R = 0`), vertical polarisation (`pol = 2`), Attachment 4 (`flag4 = 1`) |
| **Longley-Rice ITM (`NTIA/itm`)** | Official NTIA C++ library (`ITM_P2P_TLS`), Maritime Temperate climate (6 land / 7 sea), `N0 = 301` ($k = 4/3$), vertical polarisation (`pol = 1`), `mdvar = 12`, 50%/50%/50% median and 90% time |

### Total path loss (dB — higher means weaker signal)

| Path | Band | Dist | Sightline | P.1812 (50%) | ITM (50%) | ITM (90%) | SL − P.1812 | SL − ITM50 |
|---|---|---:|---:|---:|---:|---:|---:|---:|
| Bláfjöll → Perlan RVK | 2 m | 21.9 km | 110.3 | 110.2 | 102.5 | 102.6 | +0.0 | +7.8 |
| Perlan RVK → Akranes (bay) | 70 cm | 22.2 km | 127.1 | 125.1 | 121.6 | 122.0 | +2.0 | +5.5 |
| Búrfell → Selfoss | 2 m | 59.8 km | 138.2 | 138.1 | 180.5 | 184.5 | +0.0 | −42.3 |
| Hatta → Sea 90 km (near horizon) | 2 m | 90.2 km | 135.9 | 135.9 | 129.2 | 131.8 | +0.1 | +6.7 |
| Hatta → Sea 140 km (beyond) | 2 m | 140.3 km | 160.6 | 160.2 | 147.3 | 155.4 | +0.4 | +13.2 |
| Hatta → Sea 180 km (deep beyond) | 2 m | 180.4 km | 180.5 | 169.4 | 160.8 | 173.3 | +11.1 | +19.7 |
| Bláfjöll → Vík (mountain, Check 1) | 2 m | 144.1 km | 170.5 | 166.1 | 190.4 | 194.4 | +4.3 | −19.9 |
| Hatta → Perlan RVK (land) | 2 m | 162.7 km | 169.2 | 165.7 | 174.5 | 179.7 | +3.5 | −5.3 |
| Hatta → Hveravellir (highlands) | 2 m | 161.2 km | 174.9 | 173.1 | 204.9 | 212.9 | +1.7 | −30.1 |
| Stórhöfði → Esja (sea + coast) | 868 MHz | 114.3 km | 176.9 | 176.9 | 206.1 | 215.1 | +0.0 | −29.2 |
| Skeljanes → Breiðholt (urban ridge) | 868 MHz | 5.7 km | 135.9 | 135.8 | 140.8 | 140.8 | +0.0 | −4.9 |
| **Median / Mean** | | | | | | | **+0.4 / +2.1** | **−4.9 / −7.2** |

### What came out

**1. Sightline matches full ITU-R P.1812-8 closely (+0.4 dB median, +2.1 dB mean).**
Seven of eleven paths agree within 0.0 to 0.4 dB.

**2. On multi-ridge land paths Sightline is slightly conservative (+1.7 to +4.3 dB).**
On Bláfjöll–Vík, Hatta–Perlan, Perlan–Akranes and Hatta–Hveravellir,
Sightline's `max(Deygout-3, Delta-Bullington)` rule adds a small conservative
margin when two or three distinct ridges exceed single-ridge Bullington.

**3. Deep beyond the sea horizon (180 km), Sightline is +11.1 dB more conservative.**
Full P.1812 includes a troposcatter floor (~170 dB) that Sightline omits.
Leaving troposcatter out is preferable for practical FM voice planning so the
coverage map does not promise marginal signals 180–250 km out at sea.

**4. Comparison with Longley-Rice ITM splits by terrain type.**
- Over open sea and near-LOS paths, Sightline is 6–13 dB more conservative than
  ITM 50% and sits closer to ITM 90% time reliability.
- On the urban ridge (Skeljanes–Breiðholt) and long overland path
  (Hatta–Perlan), Sightline is within 5 dB of ITM 50%.
- On steep Icelandic mountain/cliff sites (Búrfell, Bláfjöll–Vík, Esja,
  Hveravellir), ITM predicts 20–42 dB more loss than both Sightline and P.1812.
  This is a known quirk of ITM's horizon-angle + bulk roughness ($\Delta h$)
  approximation on steep summits — for example, ITM's 190.4 dB on Bláfjöll–Vík
  would call the working Check 1 link ~20 dB below noise, whereas Sightline and
  P.1812 match what is heard on the air.

### Decision and limits

- **Default cable loss stays at 0 dB.** Because Sightline already tracks full
  ITU-R P.1812 closely with a small conservative cushion on ridges and deep
  sea paths — and handhelds have no coax while fixed installations vary widely —
  adding a default feeder loss or coax calculator was intentionally left out.
  Users who know their cable loss can still enter it directly.
- **Limits:** this is a model-vs-model check on bare terrain (`R = 0`), not a
  substitute for on-air measurements. Urban RF noise and building clutter on
  short town paths remain unmodeled.

---

## Check 2: fourteen MeshCore repeaters, 91 pairs, 868 MHz (16 November 2026)

**Purpose:** a look at whether the model is in the right neighbourhood. Nothing
in the model was changed because of it.

### What was compared

The Icelandic MeshCore community runs a public
[CoreScope](https://github.com/Kpa-clawbot/corescope) analyser at
`mc.flatuslifir.is`. It lists the repeaters with their positions and, for each
repeater, the neighbours it has a direct radio link with, the average
signal-to-noise ratio (SNR) on that link and how many times it was seen.

On 16 November 2026 this was read once: 21 repeaters, of which 14 had a usable
position, all in south-west Iceland (Reykjavík area, Skálafell, Esja and
Vestmannaeyjar). Between those 14 there were 41 measured links. As a check on
the copying, every distance the server reported was recomputed from the
positions; all 41 matched.

Fourteen stations make 91 pairs. Every pair was run through Sightline's own
terrain and radio sums with the batch check page (`batch.html`, see below):
41 pairs with a measured link, 50 without.

The station list itself is not kept in this repository. It is other people's
stations, some of them at home addresses.

### What had to be assumed

Nothing was known about the individual stations, so every one was given the
same figures:

| | |
|---|---|
| Radio | MeshCore EU/UK narrow: 869.618 MHz, SF8, 62.5 kHz, 22 dBm |
| Antenna | 3 dBi |
| Height | 3 m above the surface in the terrain data (the surface includes roofs) |
| Noise at the receiver | -120 dBm (a quiet receiver), so a link needs an SNR of -10 dB or better |
| Terrain | smart detail: 10 m everywhere, 2 m near the antennas and where it matters |

**These assumptions are known to be wrong for some stations.** At least the
Kambshorn repeater runs a high-gain collinear antenna, and other hilltop sites
probably do too. Real antennas, heights and cable losses will be asked for and
the check run again with them.

The run was made from `tf5nn.github.io` at commit `af1970b`: 575 terrain blocks,
96 seconds.

### What came out

**1. When the model says "no link", it was right every time.**
28 pairs were predicted below the -10 dB limit. None of them has ever been
measured as a link.

**2. Links that exist come out as workable: 40 of 41.**
The one miss is a 108 km pair predicted far below the limit and seen exactly
once. A single sighting like that is most likely a hop attributed to the wrong
station.

**3. Clear line-of-sight links are predicted strong and measured strong.**
Links to the hilltop repeaters with nothing in the way were predicted at +26 to
+39 dB and measured at +6.6 to +10.8 dB. That agrees as far as it can: a LoRa
receiver's SNR figure stops rising at around +8 to +12 dB however strong the
signal is, so these links cannot show how accurate the margin is.

**4. On blocked links in town the model is too optimistic.**
The useful comparison is the links measured clearly below that ceiling: SNR
under +4 dB, seen five times or more. There are 15.

| Predicted minus measured SNR | |
|---|---|
| Median | +16 dB (model too optimistic) |
| Mean | +16 dB |
| Range | -11 dB to +50 dB |

- The worst are very short links between stations in town, 1 to 2 km apart:
  30 to 50 dB too optimistic.
- Where the model sees more than about 45 dB of terrain loss it is 5 to 11 dB
  too *pessimistic*. That is expected: only packets that got through are
  averaged, so a link on the edge looks better than it is.

**5. One long sea path is predicted too weak.**
Vestmannaeyjar to Esja, 118 km: predicted right at the edge (blocked, 15 dB of
terrain loss), measured strong on eight sightings. High-gain antennas at both
hilltop sites would explain most of that; so could the guessed 3 m height, a
rounded position, or radio waves bending more than usual over the sea.

**6. Pairs never measured: 22 of 50 "should work" by the model.**
Most of those are predicted between -10 and +5 dB, which the optimism in point
4 would push under the limit. A pair can also be silent simply because the
mesh never routed that way.

### Why the model is probably too optimistic in town

These cannot be told apart with this data.

- **Radio noise.** The analyser's own observers report a noise floor of about
  -115 dBm and -112 dBm in the Reykjavík area (24-hour averages), against the
  model's quiet -120 dBm. That alone is 5 to 8 dB. One observer in
  Vestmannaeyjar reports about -83 dBm.
- **Guessed stations.** A node in a window or an attic is easily 10 to 20 dB
  worse than an antenna 3 m above the roof, which is where the model put all
  of them.
- **Rows of rooftops.** The model counts at most three obstacles on a path.

Taking the noise off leaves roughly 8 to 10 dB, inside the "give or take
10 dB" the app already states, but it leans one way.

### What to take from it

- Trust a "blocked, unlikely" verdict.
- On a blocked path in town at 868 MHz, read Marginal or Good as "probably
  not".
- On clear paths the model and reality agree as far as this data can show.

### Limits of this check

- Station antennas, heights and cable losses were guessed, and the guess is
  known to be wrong for at least one site.
- How the analyser works out the average SNR for a pair was not confirmed.
- Positions may be rounded or deliberately imprecise.
- One network, one band, one afternoon.

### Still to do

- Ask the community for the real antenna, height and cable loss per repeater,
  and run it again.
- Consider a noise-floor setting for LoRa. Not decided.

### Running it yourself

Open `batch.html` on the site, paste a list like this, and press "Run the
check":

```json
{
  "title": "optional description",
  "nodes": [
    { "id": "a", "name": "Hill", "lat": 64.1, "lon": -21.9 },
    { "id": "b", "name": "Town", "lat": 64.0, "lon": -21.8 }
  ],
  "links": [
    { "a": "a", "b": "b", "snr": 5.2, "count": 40 }
  ]
}
```

It prints predicted against measured SNR for every pair and a short summary.
Everything happens in the browser.

---

## Check 1: one 143 km path on the 2 m band (16 November 2026)

**Outcome: matches, after a change to the model.**

A path from the Bláfjöll 2 m repeater (output 145.650 MHz, input 145.050 MHz)
to a spot on the south coast, 142.55 km away, over a mountain that stands
635 m above the line of sight.

**On the air:** with a 5 W handheld and a rubber duck the repeater opens but
the signal is not readable. With a 3-element yagi on the same radio it gets
through.

**Before:** the model said Good, +12.8 dB, with 24.4 dB of terrain loss from a
single knife edge. About 10 to 15 dB too kind.

**Changed (commit `451c2fe`):**

- Terrain loss is now the larger of two methods: knife-edge diffraction over at
  most three ridges, and the ITU-R P.526 single-ridge (Bullington) method with
  its allowance for broad, real terrain,
  `(1 - exp(-L/6)) * (10 + 0.02 * d_km)`. On this path: 24.4 + 12.6 = 37.0 dB.
  A unit test reproduces these numbers.
- A stock rubber duck is taken as -3 dBi.

**After:** Marginal with the rubber duck, Good with the yagi, which is what is
heard.

**Limits:** one path. The repeater's antenna (6 dBi), mast (10 m) and cable
loss (1.5 dB) were guessed, and the yagi's gain (6.5 dBi) is an estimate.
