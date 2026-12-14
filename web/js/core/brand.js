// The name the app goes by. The public site is Bio-Scry; a build for an organisation
// (tools/web/build-site.sh BRAND=<name>) puts its own in config.js.
const c = globalThis.BENCHTOP_CONFIG?.brand || {};
export const BRAND = {
  /** As shown: window title, notifications, reports. */
  name: c.name || "Bio-Scry",
  /** In file names the app makes. */
  slug: c.slug || "bio-scry",
  /** The extension of a saved project (the public site's .bioscry files always open too). */
  ext: c.ext || "bioscry",
  /** Where a report says it was made ("" leaves the address out). */
  site: c.site ?? "bioscry.app",
  /** Its own colour for reports (a hex colour), or null for the app's. */
  accent: c.accent || null,
  /** Its logo (a path on this site), or null. */
  mark: c.mark || null,
  /** A standing notice: [short, full] (shown on the licences page), or null. */
  notice: c.notice || null,
};
