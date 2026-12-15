// Tailwind build for the admin UI. Output is committed (frontend/styles/tailwind.css)
// so every way of running the app — Docker, scripts/start.sh, install.sh — serves
// it without a build step. After changing classes in frontend/, run: npm run build:assets
// (scripts/assets/build.js).
//
// No plugins and the default theme on purpose: this reproduces what the Tailwind
// Play CDN (v3.4.17) generated before. DaisyUI is NOT a plugin here; its prebuilt
// full.css is copied to frontend/vendor/ and loaded before styles/index.css, the
// same order the CDN setup had. The other vendored files are copied by the same script.
module.exports = {
  content: ['./frontend/**/*.{html,js}', '!./frontend/vendor/**'],
};
