# Swatch

Turn any photo into a printable paint-by-numbers pattern, with a mixing recipe for every color.

**Live app:** https://harborapps.github.io/Swatch/

## How it works

- **Static site.** Everything runs in the browser (a Web Worker does the image work). Photos never leave the device. Hosted on GitHub Pages; no backend.
- **Print size** from 6×6 in up to 48×72 in (4×6 ft). The photo is center-cropped to the size's shape. Smallest area, thinnest strip, line weight and number size are all set in real inches/points, so every size stays paintable and readable; posters allow slightly larger minimum areas since they're viewed from farther away.
- **Colors slider (12–48)** sets how many paints the picture uses. **Detail slider (1–5)** sets the smallest area size and how much the photo is smoothed.
- **Pipeline** (`js/worker.js`): resize to 1000px → smooth → pick N colors with k-means in OKLab and snap each to a distinct color from the 500-color library → merge areas that are too small or too thin to paint → trace outlines along region borders and smooth each shared border once, so neighbors stay watertight → place each number at the widest point of its area.
- **Outputs:** true-size pattern PDF (for a print shop), color key PDF (letter), painted preview PNG, pattern SVG, and a print-at-home view. PDFs are made in the browser with jsPDF + svg2pdf.js (in `vendor/`, MIT).
- **Painted preview** shows what the finished painting looks like with the chosen number of library colors.

## Color library

`data/library.json` holds ~500 colors, each with a recipe of 1–3 base paints in simple parts. It's built by `scripts/build-library.mjs`, which predicts paint mixes with Kubelka-Munk pigment mixing (spectral.js) and picks the 500 most evenly spread, easiest-to-mix colors.

**The current library is temporary.** The base paint colors in `data/paints.json` are typical pigment colors, not measured.

### Calibrating with real paints

1. Buy the base paints listed in `data/paints.json` (one line, e.g. Master's Touch acrylics from Hobby Lobby).
2. Paint an opaque swatch of each on white card. Let it dry fully (acrylics darken as they dry).
3. Measure each dry swatch with a color sensor (e.g. Nix) or a photo under daylight bulbs with a white reference, and put the hex value into `data/paints.json`. Adjust `strength` if a paint is much stronger or weaker in mixes than predicted (phthalos are very strong).
4. Set `"calibrated": true` and rebuild:

```
npm install
npm run build-library
```
