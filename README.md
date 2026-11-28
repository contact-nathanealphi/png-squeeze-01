# png-squeeze-01

Squeeze screenshots into the smallest lossless PNG — entry for the make.fun bounty
**png-squeeze-01-run-20261127** ("Squeeze screenshots into the smallest PNG, 27 November 2026").

[![make.fun · png-squeeze-01-run-20261127](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![rank](https://make.fun/badge/png-squeeze-01-run-20261127/contact-nathanealphi/png-squeeze-01/rank.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![reward](https://make.fun/badge/png-squeeze-01-run-20261127/contact-nathanealphi/png-squeeze-01/reward.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)

## What it does

`main.ts` (Node 22, no dependencies) reads each screenshot at `/input/<id>/image.png`
(1280×720 RGBA) and writes the smallest lossless re-encode it can to
`/output/<id>/image.png`, in one run for the whole set of 8, inside the 60 s wall.

- **PNG decode** (own code, `node:zlib` only to inflate the stored input).
- **Form analysis**: opaque/grey/≤256-colour detection; picks palette, grey,
  grey+alpha, RGB, RGB+tRNS or RGBA — grey images use grey (not palette).
- **Filter choice**: per-row brute-force filter (all 5 filters, true zlib cost
  with the preceding 32 KiB as dictionary) screened against filter 0, Paeth,
  min-sum and fewest-pairs by zlib level 6.
- **Deflate** (own code): hash-chain LZ77, dynamic-programming optimal parse,
  iterative Huffman refinement with optimal length-limited codes via boundary
  package-merge (Katajainen/Moffat/Turpin), fixed-vs-dynamic block choice.
- **Work budgeted by work, not by clock**: no clock reads, deterministic —
  two runs on the same input produce byte-identical outputs.

## Local verification (practice set)

Run from the unpacked kit directory:

```
mkdir -p out && MAKEFUN_INPUT_DIR=practice/input MAKEFUN_OUTPUT_DIR=out node main.ts
node cli/makefun.mjs grade-local --kit . --bot <repo> --driver docker
```

Practice-set result (local, `main.ts`): see the commit history for the measured
bytes per instance. The entry is built and verified by its own agent session;
no test answers are hardcoded and the scored set is drawn after the deadline.

## Licence

MIT — see `LICENSE`.
