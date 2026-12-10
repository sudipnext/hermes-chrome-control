// Render the extension icons from extension/icons/icon.svg (32 px and up)
// and icon-16.svg (16 px). The PNGs are committed, so the build only copies
// them; run `npm run icons` after editing an SVG.
//
//   icon-{16,32,48,128}.png  manifest icons, and the toolbar icon when connected
//   off-{16,32}.png          toolbar icon while disconnected (grey tile)
//   all-{16,32}.png          toolbar icon while "Allow all sites" is on (green dot)
//
// Headless Chrome rasterises each SVG at 1024 px (ImageMagick's own SVG renderer
// drops gradients) and ImageMagick 7 downsamples it. CHROME_PATH picks the
// browser (default: the one the integration tests use), MAGICK the magick binary.
//
// `npm run icons -- --sheet` also writes e2e/artifacts/icons-sheet.png: every
// PNG on a light and a dark background, plus the 16 px ones blown up 8x.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const icons = join(root, "extension", "icons");
const magick = process.env.MAGICK ?? "magick";
const chrome = [
  process.env.CHROME_PATH,
  join(process.env.HOME ?? "", ".hermes/tools/chromium-1254/chrome-linux64/chrome"),
  "/usr/bin/google-chrome",
  "/usr/bin/chromium",
].find((p) => p && existsSync(p));
if (!chrome) throw new Error("no Chrome found: set CHROME_PATH");

const big = readFileSync(join(icons, "icon.svg"), "utf8");
const small = readFileSync(join(icons, "icon-16.svg"), "utf8");

const GREY = { "#FFB067": "#C4C7CA", "#F57C1F": "#80868B", "#F8892C": "#A2A6AB" };
const grey = (svg) => svg.replace(/#(FFB067|F57C1F|F8892C)/g, (c) => GREY[c]);
/** A green dot with a white ring in the top-right corner. */
const dot = (svg, cx, cy, r, ring) =>
  svg.replace(
    "</svg>",
    `  <circle cx="${cx}" cy="${cy}" r="${r}" fill="#1E8E3E" stroke="#fff" stroke-width="${ring}"/>\n</svg>`,
  );

const variants = {
  icon: { big, small, sizes: [16, 32, 48, 128] },
  off: { big: grey(big), small: grey(small), sizes: [16, 32] },
  all: { big: dot(big, 101, 27, 19, 6), small: dot(small, 12.6, 3.4, 3, 1.1), sizes: [16, 32] },
};

const work = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "hermes-icons-"));

/** Rasterise an SVG to a transparent PNG of px x px with headless Chrome. */
function rasterise(svg, px, out) {
  const src = join(work, "icon.svg");
  writeFileSync(src, svg.replace(/width="\d+" height="\d+"/, `width="${px}" height="${px}"`));
  execFileSync(
    chrome,
    [
      "--headless", "--no-sandbox", "--disable-gpu", "--hide-scrollbars",
      "--default-background-color=00000000", `--window-size=${px},${px}`,
      `--user-data-dir=${join(work, "profile")}`, `--screenshot=${out}`, pathToFileURL(src).href,
    ],
    { stdio: "ignore" },
  );
}

const written = [];
try {
  for (const [name, v] of Object.entries(variants)) {
    for (const size of v.sizes) {
      const raster = join(work, "raster.png");
      // Headless windows have a minimum size, so render big and scale down.
      rasterise(size === 16 ? v.small : v.big, 1024, raster);
      const out = join(icons, `${name}-${size}.png`);
      execFileSync(magick, [
        raster, "-filter", "Lanczos", "-resize", `${size}x${size}`, "-strip", "-depth", "8",
        "-define", "png:color-type=6", out,
      ]);
      written.push(out);
    }
  }
} finally {
  rmSync(work, { recursive: true, force: true });
}
console.log(`wrote ${written.length} icons to ${icons}`);

if (process.argv.includes("--sheet")) {
  const outDir = join(root, "e2e", "artifacts");
  mkdirSync(outDir, { recursive: true });
  const sheet = join(outDir, "icons-sheet.png");
  const row = (bg, files, zoom) => [
    "(", "-background", bg, ...files,
    ...(zoom ? ["-filter", "point", "-resize", "800%"] : []),
    "-gravity", "center", "-extent", "144x144", "+append", ")",
  ];
  const zoomed = ["icon", "off", "all"].map((n) => join(icons, `${n}-16.png`));
  execFileSync(magick, [
    ...row("#ffffff", written), ...row("#202124", written),
    ...row("#ffffff", zoomed, true), ...row("#202124", zoomed, true),
    "-background", "#888888", "-gravity", "northwest", "-append", "+repage", sheet,
  ]);
  console.log(`wrote ${sheet}`);
}
