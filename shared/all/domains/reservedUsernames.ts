/**
 * Usernames nobody can register or change to.
 *
 * Profiles live at the root of the site (`/<username>`), so a username that
 * equals a top-level route would be shadowed by that route (Next matches
 * static segments before the dynamic `[username]` one), and a route added
 * later would take over an existing profile's URL. Every top-level segment of
 * apps/factiii-web/src/app is listed here; the web test
 * apps/factiii-web/src/app/reservedUsernames.test.ts fails when a new one is
 * missing. The forward-looking words hold names we may want as routes or
 * subdomains later, or that would let an account pass as the platform.
 *
 * Matching is case-insensitive: entries are lowercase and the input is
 * lowercased before the lookup.
 */

// Top-level segments of apps/factiii-web/src/app (directories and route
// files), plus the paths next.config.ts redirects or rewrites at the root.
const ROUTE_SEGMENTS = [
  'about',
  'admin',
  'ai',
  'ai-tools',
  'analytics',
  'api',
  'audit',
  'aup',
  'biometric-verification',
  'chat',
  'compare',
  'contact',
  'cookies',
  'credits',
  'dev',
  'dmca',
  'download',
  'dsar',
  'e2ee-chat',
  'eula',
  'explore',
  'f',
  'fact',
  'features',
  'fids',
  'games',
  'gant',
  'home',
  'hub',
  'invite',
  'iq',
  'login',
  'magic-link',
  'map',
  'moderation',
  'notifications',
  'oauth',
  'onboarding',
  'opengraph',
  'payment',
  'pitch',
  'post',
  'preview-login',
  'pricing',
  'privacy',
  'private-post',
  'products',
  'record',
  'research',
  'reset-password',
  'routines',
  'runners',
  's',
  'saved',
  'scheduled',
  'scratchpad',
  'search',
  'settings',
  'shop',
  'signup',
  'tags',
  'terminal',
  'terms',
  'test',
  'test-embeds',
  'transfer',
  'trello',
  'trending',
  // The old profile prefix; /user/<name> now redirects to /<name>.
  'user',
  'vault',
  'verify',
  'verify-email',
  'vol2',
  'waitlist',
  // Redirected or rewritten in next.config.ts.
  'company',
  // The old spaces list, now the Hub's Spaces tab (/hub/spaces).
  'spaces',
  'fun',
  'index',
  'ingest',
  'sitemap',
  'sitemap-index',
  '.well-known'
] as const;

// Metadata routes and files served at the root (app/*.ts route files and
// public/). Usernames cannot contain a dot, so the dotted ones can never be
// registered; they are listed so the list reads as the full set of root paths.
const ROOT_FILES = [
  'robots',
  'robots.txt',
  'sitemap.xml',
  'llms.txt',
  'llms-full.txt',
  'favicon.ico',
  'icon',
  'icons',
  'apple-icon',
  'manifest',
  'manifest.json',
  'manifest.webmanifest',
  'opengraph-image',
  'twitter-image',
  'images',
  'cesium',
  'worklets',
  'scratchpad-fixtures',
  'runner.sh'
] as const;

// Not routes yet: names worth keeping free for routes, subdomains or the
// platform's own accounts.
const FORWARD_LOOKING = [
  'app',
  'help',
  'www',
  'mail',
  'oakbox',
  'factiii',
  'support',
  'blog',
  'docs',
  'status',
  'static',
  '_next',
  'assets',
  'login',
  'logout',
  'me',
  'new',
  'edit'
] as const;

export const RESERVED_USERNAMES: ReadonlySet<string> = new Set<string>([
  ...ROUTE_SEGMENTS,
  ...ROOT_FILES,
  ...FORWARD_LOOKING
]);

// Real accounts, or names that would let an account pass as one. Kept apart from
// RESERVED_USERNAMES because that set also means "this URL is a route, not a
// profile" (proxy, noindex, render access, mobile links), and /jon must stay a
// profile. Their holders keep them: only a change of name is checked.
const PROTECTED_ACCOUNT_NAMES: ReadonlySet<string> = new Set<string>([
  'jon',
  'factiii-bot',
  'system-bot',
  'outrank',
  'reddit',
  'wikipedia',
  'bluesky',
  'apple'
]);

export const RESERVED_USERNAME_MESSAGE = 'That name is reserved.';

export const isReservedUsername = (username: string): boolean =>
  RESERVED_USERNAMES.has(username.trim().toLowerCase());

/** Whether a new or changed username is refused: a route or a protected name. */
export const isUnclaimableUsername = (username: string): boolean =>
  isReservedUsername(username) ||
  PROTECTED_ACCOUNT_NAMES.has(username.trim().toLowerCase());
