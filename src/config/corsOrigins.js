// Which browser origins may call the API.
//
// Exact origins come first: production (FRONTEND_URL, set on Render), the Capacitor
// shells and the local Vite servers. On top of those, Netlify's deploy previews for the
// apply-right site, so a pull request on the app can be signed in to and checked on a
// real phone before it merges. The pattern is anchored at both ends and names the site:
// a `deploy-preview-N--apply-right` host can only be created by that Netlify site, so no
// other Netlify site, and no look-alike domain, gets through.
// FRONTEND_URL is read on each call, so it holds even if the env loads after this file.
const EXACT_ORIGINS = [
  "https://localhost", // Capacitor Android default
  "capacitor://localhost", // Capacitor iOS default
  "http://localhost:5173", // Vite dev server
  "http://localhost:5174", // Vite dev server
  "http://localhost:4173", // Vite preview server
];

const NETLIFY_DEPLOY_PREVIEW = /^https:\/\/deploy-preview-\d+--apply-right\.netlify\.app$/;

const isAllowedOrigin = (origin) =>
  (!!process.env.FRONTEND_URL && origin === process.env.FRONTEND_URL) || // Netlify production (set on Render)
  EXACT_ORIGINS.includes(origin) ||
  NETLIFY_DEPLOY_PREVIEW.test(origin);

module.exports = { isAllowedOrigin, NETLIFY_DEPLOY_PREVIEW };
