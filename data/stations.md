# Station layers

`stations.csv` is the list of stations Sightline can show on the map: one line
per station. It is the only place to edit. Open it in Excel, LibreOffice or on
GitHub, change it, save it as CSV, and the app picks it up.

Turn a layer on with the layers button in the corner of the map. Tap a station
to see its details and to use it as point A or B; the app then fills in that
end's power, antenna and height from this sheet.

## The columns

| Column | What goes in it | If left empty |
|---|---|---|
| `layer` | Which layer the station belongs to: a short word such as `ira`. Every different word becomes its own tick box on the map. | The line is skipped. |
| `show` | `yes` to show the station in the app. Anything else keeps it in the sheet but off the map. | Not shown. |
| `callsign` | Callsign or channel name, for example `TF3RPB`. Also used in share links, so keep it unique among shown stations. | The site name is used. |
| `name` | The site, for example `Bláfjöll`. | |
| `type` | `FM`, `D-STAR`, `DMR`, `APRS` ... Shown in the name, as "2 m FM". | |
| `output_mhz` | The frequency the station transmits on: what you listen to. | No frequencies are shown; the 2 m band is assumed. |
| `input_mhz` | The frequency the station listens on: what you transmit on. | Only the output is shown. |
| `tone` | Tone or colour code, for example `88.5` or `CC1`. | Not shown. |
| `lat`, `lon` | Position in decimal degrees, WGS84. West is negative. | The line is skipped and reported. |
| `power_w` | Transmit power in watts. | **25 W is assumed.** |
| `antenna` | A description, for example `Kathrein 2-dipole VHF`. For reading only. | |
| `gain_dbi` | Antenna gain in dBi. This is the figure the sums use. | **6 dBi is assumed** (a collinear). |
| `height_m` | Antenna height above the ground, in metres. | **10 m is assumed.** |
| `cable_db` | Loss in cable and filters, in dB. | 0 dB. |
| `status` | `active`, `off air` ... Shown in the details. | |
| `position_confidence` | `high`, `medium` or `low`: how sure the position is. Shown in the details. | |
| `source` | Where the information came from. | |
| `notes` | Anything worth knowing. Shown in the details. | |
| `notes_is` | The same notes in Icelandic, shown when the app is in Icelandic. | The English `notes`. |
| `id` | A unique name for share links, for example `SAR-Bláfjöll`. Only needed when the callsign repeats, as channel names such as `Rás 1` do. | The callsign, or else the site name. |

Where a figure is assumed, the app says so next to it.

## Adding a layer

Add lines with a new word in the `layer` column, for example `sar`, and `yes`
under `show`. A new tick box appears by itself. The tick box is named after
the word unless a proper name is listed for it in `js/strings.js`, in English
and Icelandic, as `layer.` followed by the word; `ira`, `ira-aprs`, `f4x4`, `sar` and `meshcore` already have
names.

## The notices

While any layer is on, a box under the map says the details are given in
good faith as of a date, and what each layer's stations may be used for (a
licence, members only ...). The same rule shows on each station's card. The
wording is in `js/strings.js`, in English and Icelandic, under `notice.`; which
layer gets which notice is at the top of `js/stations.js`. **Change the date in
`notice.data` whenever the sheet is checked again.**

## Good to know when editing

- Either commas or semicolons between columns work, and decimal commas
  (`64,23889`) are understood, so a file saved by an Icelandic Excel is fine.
- The first line with the column names must stay as it is. The order of the
  columns does not matter, and extra columns are ignored.
- An automatic check runs on every change: it fails if a shown station has no
  usable position or a frequency that is not a number.

## What is in it now

Layer `ira`: ÍRA's voice and digital repeaters, from
<https://www.ira.is/endurvarpar/> and the ÍRA annual report 2026. Nine are
shown. Antenna heights are not published anywhere, and antenna types for only
two, so most of those are the assumed figures above.

Layer `ira-aprs`: ÍRA's APRS digipeaters and iGates on 144.800 MHz, from the
ÍRA annual report 2026 (status as of February 2026), checked against aprs.fi
on 28 November 2026. Five are shown. Kept off the map: TF1APB on Reynisfjall
(no longer active), TF3RPF in Hraunbær and TF8APA on Þorbjarnarfell (not heard
on aprs.fi in 24 hours), and TF1SS-1, whose published locator does not match
its site.

Layers `f4x4` and `sar`: the Ferðaklúbburinn 4x4 repeaters (11) and the
Landsbjörg search-and-rescue repeaters (43, of which 35 are shown; the 8
marked inactive on the map are kept with `no` under `show`). Sites and status
from the repeater maps on <https://www.f4x4.is/nefndir/fjarskiptanefnd/>
(8 October 2025), positions as described in `data/README.md`. Power,
antenna and height are filled in where known; elsewhere the assumed figures
above are used.
The callsign column holds the channel
(`Rás 44`), so each line has an `id`.

**No frequencies or tones go on these lines.** The clubs do not publish
them. The app then works the link out on the 2 m band, which is close
enough to these VHF channels for a path estimate. The automatic check fails
if a frequency is added to a `f4x4` or `sar` line.

Where an antenna gain is given as "dB" it is used as dBi as it stands; if it
is really dBd, those stations are about 2 dB better than shown.
