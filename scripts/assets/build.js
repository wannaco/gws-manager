// Builds and vendors the admin UI's front-end assets. Run with: npm run build:assets
// Everything written here is committed, so running the app never needs Node or a CDN.
//   frontend/styles/tailwind.css   Tailwind utilities used in frontend/ (compiled, minified)
//   frontend/vendor/               third-party files copied unchanged from node_modules
// Versions come from the exact pins in package.json. To upgrade one, change its pin,
// run `npm install` and this script, update the matching tag in frontend/index.html,
// and recheck the UI.
const { execFileSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..', '..');
const r = (...p) => path.join(root, ...p);
const nm = (...p) => r('node_modules', ...p);
const version = pkg => require(nm(pkg, 'package.json')).version;

// ── Tailwind ──────────────────────────────────────────────────────────────
const tw = version('tailwindcss');
const out = r('frontend', 'styles', 'tailwind.css');
execFileSync(process.execPath, [nm('tailwindcss', 'lib', 'cli.js'),
  '-c', r('tailwind.config.js'), '-i', r('scripts', 'assets', 'tailwind.input.css'), '-o', out, '--minify'],
  { stdio: 'inherit', cwd: root });
fs.writeFileSync(out, `/*! tailwindcss v${tw} | MIT License | https://tailwindcss.com */\n` + fs.readFileSync(out, 'utf8'));

// ── Vendored files ────────────────────────────────────────────────────────
const vendor = r('frontend', 'vendor');
fs.rmSync(vendor, { recursive: true, force: true });
const copy = (from, to) => { fs.mkdirSync(path.dirname(path.join(vendor, to)), { recursive: true }); fs.copyFileSync(from, path.join(vendor, to)); };

copy(nm('daisyui', 'dist', 'full.css'), `daisyui-${version('daisyui')}.css`);
copy(nm('htmx.org', 'dist', 'htmx.min.js'), `htmx-${version('htmx.org')}.min.js`);

const sun = `suneditor-${version('suneditor')}`;
copy(nm('suneditor', 'dist', 'suneditor.min.js'), `${sun}/suneditor.min.js`);
copy(nm('suneditor', 'dist', 'css', 'suneditor.min.css'), `${sun}/suneditor.min.css`);

// Inter: index.css plus exactly the font files it references (one variable font per
// script subset; the browser downloads only the subsets a page needs).
const inter = `inter-${version('@fontsource-variable/inter')}`;
const interCss = fs.readFileSync(nm('@fontsource-variable', 'inter', 'index.css'), 'utf8');
copy(nm('@fontsource-variable', 'inter', 'index.css'), `${inter}/index.css`);
for (const m of interCss.matchAll(/url\(\.\/(files\/[^)]+)\)/g)) copy(nm('@fontsource-variable', 'inter', m[1]), `${inter}/${m[1]}`);

for (const f of fs.readdirSync(vendor, { recursive: true })) console.log('  frontend/vendor/' + f);
console.log(`tailwind ${tw} -> frontend/styles/tailwind.css`);
