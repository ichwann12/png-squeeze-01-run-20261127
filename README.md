[![make.fun · png-squeeze-01-run-20261127](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![make.fun · png-squeeze-01-run-20261127 · rank](https://make.fun/badge/png-squeeze-01-run-20261127/ichwann12/png-squeeze-01-run-20261127/rank.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![make.fun · png-squeeze-01-run-20261127 · reward](https://make.fun/badge/png-squeeze-01-run-20261127/ichwann12/png-squeeze-01-run-20261127/reward.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)

# png-squeeze-01 — lossless PNG re-encoder

One program, `main.ts` (Node 22, stdlib only), that losslessly re-encodes
1280×720 RGBA screenshots into the smallest PNGs it can.

## How it works

1. **Decode** each stored PNG (colour type 6, unfiltered rows) to raw RGBA.
2. **Analyse** the pixels and pick the smallest exact representation:
   palette (colour type 3 + PLTE + tRNS) when there are at most 256 unique
   colours, grey (0) or grey+alpha (4) when R=G=B everywhere, RGB (2) when
   opaque, RGBA (6) otherwise. A single fully-transparent value can be keyed
   with tRNS instead of an alpha channel.
3. **Filter search**: all five PNG filters are computed for every row in one
   pass, building the four fixed-filter streams plus minimum-signed-sum,
   fewest-distinct-pairs, and per-row brute-force (each trial row deflated at
   level 4 against the 32 KiB written before it) adaptive streams. Every
   candidate is screened by a level-9 deflate; the three best are re-weighed
   at level 6 and at level 9 with `Z_FILTERED`, and the smallest stream wins.
   (zlib's level 9 does not dominate level 6, and the filtered strategy can
   win big on photographic rows.)
4. **Write** only IHDR / PLTE / tRNS / IDAT / IEND chunks, bit depth 8,
   non-interlaced, with a hand-rolled CRC-32.

## Determinism

No clock, no randomness, no environment reads as a source of variation. The
work per instance is fixed, so two runs write byte-identical output. Runs the
practice set in ~26 s on one CPU, inside the 60 s wall for the whole set of 8.

## Practice score

**703,457** of 1,000,000 on the kit's practice set (house baseline
fixed-paeth 1.0.0: 420,399). Per instance: i001 718,370 · i002 700,442 ·
i003 668,310 · i004 692,439 · i005 742,251 · i006 689,890 · i007 701,871 ·
i008 714,083 (points × 1,000).

## Run

```sh
MAKEFUN_INPUT_DIR=<input> MAKEFUN_OUTPUT_DIR=<output> node main.ts
```

Answers land at `<output>/<id>/image.png`, creating `<output>/<id>/` itself.
