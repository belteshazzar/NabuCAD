/** Deployment settings for the shared-shape catalogue. */

/** Static catalogue site (index.json, packages/*.nabu, thumbs/*.png). Trailing slash required. */
const DEFAULT_CATALOG_URL = 'https://belteshazzar.github.io/NabuCAD-catalog/';
// Override for development with localStorage.setItem('nabucad.catalogUrl', 'http://localhost:4174/').
export const CATALOG_URL = (() => { try { return (typeof window !== 'undefined' && window.localStorage.getItem('nabucad.catalogUrl')) || DEFAULT_CATALOG_URL; } catch { return DEFAULT_CATALOG_URL; } })();

/** Where the catalogue's source lives, for the "open a pull request" fallback and links. */
export const CATALOG_REPO_URL = 'https://github.com/belteshazzar/NabuCAD-catalog';

/**
 * Publish endpoint (the Cloudflare Worker in the catalogue repo's publish-worker/ folder) that turns a
 * submitted package into a pull request. Empty means "not deployed": the Share dialog then downloads the
 * package and explains how to open the pull request by hand.
 */
export const PUBLISH_URL = 'https://nabucad-publish.nabucad.workers.dev';

/**
 * Shared assistant access (the Cloudflare Worker in assistant-worker/) for people with an invite code.
 * Empty means "not deployed": the invite code field is hidden and the assistant needs the user's own key.
 * Override for development with localStorage.setItem('nabucad.assistantUrl', 'http://localhost:8787').
 */
const DEFAULT_ASSISTANT_URL = 'https://nabucad-assistant.nabucad.workers.dev';
export const ASSISTANT_URL = (() => { try { return (typeof window !== 'undefined' && window.localStorage.getItem('nabucad.assistantUrl')) || DEFAULT_ASSISTANT_URL; } catch { return DEFAULT_ASSISTANT_URL; } })();
