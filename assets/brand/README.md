# The Last Harness brand assets

This directory contains the canonical The Last Harness marks for repository documentation and contributor/design use. These are repository-only assets, not TLH runtime resources.

## Provenance and variants

The four marks were introduced together in commit [`f05a75b`](https://github.com/diegopetrucci/the-last-harness/commit/f05a75bc1db479a10a8440c49135441359b2adf8) (`Add TLH brand marks (#87)`, 2026-06-01). The SVG files are the vector variants; the PNG files are 1024×1024 raster variants.

| Variant | SVG | PNG | Use |
| --- | --- | --- | --- |
| Dark | [`tlh-mark-dark.svg`](tlh-mark-dark.svg) | [`tlh-mark-dark.png`](tlh-mark-dark.png) | Dark background |
| Light | [`tlh-mark-light.svg`](tlh-mark-light.svg) | [`tlh-mark-light.png`](tlh-mark-light.png) | Warm light background |
| Glyph | [`tlh-glyph.svg`](tlh-glyph.svg) | [`tlh-glyph.png`](tlh-glyph.png) | Single-colour glyph for tinted icon catalogs |

### Glyph vs marks

Use the dark or light mark wherever the full-colour brand image fits. Use the glyph where a catalog tints icons as template images (for example Rex pane glyphs): the marks' opaque rounded-square background would render as a blank square there. The glyph is one compound path with no `fill` attribute (it renders in the default black), in [Simple Icons](https://github.com/simple-icons/simple-icons/blob/develop/CONTRIBUTING.md) format (24×24 viewBox, spanning the full height); the PNG is a 1024×1024 black glyph on a transparent background rendered from the SVG.

The glyph was derived from the mark geometry minus the background, rounded to three decimals, when it was added to `assets/brand/`.

Do not change or remove an existing mark as part of unrelated documentation or packaging work. Add approved variants here with their provenance and usage guidance.

## npm exclusion

These marks are intentionally excluded from the npm package. The root [`package.json`](../../package.json) `files` allowlist does not include `assets/`, so `npm pack` publishes none of this directory. The files remain available from the repository for documentation and design use.
