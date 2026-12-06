// Builds the admin UI's CSS. Run with: npm run build:css
// Both outputs are committed, so running the app never needs Node.
//   frontend/styles/tailwind.css      Tailwind utilities used in frontend/ (compiled, minified)
//   frontend/vendor/daisyui-*.css     daisyUI's prebuilt full.css, copied unchanged
const { execFileSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..', '..');
const r = p => path.join(root, p);
const twVersion = require(r('node_modules/tailwindcss/package.json')).version;
const daisyVersion = require(r('node_modules/daisyui/package.json')).version;

const out = r('frontend/styles/tailwind.css');
execFileSync(process.execPath, [r('node_modules/tailwindcss/lib/cli.js'),
  '-c', r('tailwind.config.js'), '-i', r('scripts/css/tailwind.input.css'), '-o', out, '--minify'],
  { stdio: 'inherit', cwd: root });
fs.writeFileSync(out, `/*! tailwindcss v${twVersion} | MIT License | https://tailwindcss.com */\n` + fs.readFileSync(out, 'utf8'));

const vendor = r('frontend/vendor');
fs.mkdirSync(vendor, { recursive: true });
for (const f of fs.readdirSync(vendor)) if (/^daisyui-.*\.css$/.test(f)) fs.unlinkSync(path.join(vendor, f));
fs.copyFileSync(r('node_modules/daisyui/dist/full.css'), path.join(vendor, `daisyui-${daisyVersion}.css`));
console.log(`tailwind ${twVersion} -> frontend/styles/tailwind.css, daisyui ${daisyVersion} -> frontend/vendor/daisyui-${daisyVersion}.css`);
