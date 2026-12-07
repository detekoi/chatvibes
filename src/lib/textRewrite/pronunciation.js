// src/lib/textRewrite/pronunciation.js
// Built-in Twitch acronym expansions merged with a channel's custom entries.
//
// The built-in list lives in tts-config.json rather than here because
// `npm run sync-constants` copies that file into the web UI's function bundle,
// which is what keeps the dashboard's validation limits from drifting away
// from the bot's.

import { readFileSync } from 'fs';
import { dirname, join } from 'path';
import { fileURLToPath } from 'url';
import { compileRules, applyRewrites } from './replaceEngine.js';
import { URL_REGEX } from '../urlProcessor.js';
import { resolveChannelLocale, DEFAULT_LOCALE } from '../../i18n/index.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ttsConfig = JSON.parse(
    readFileSync(join(__dirname, '../../components/tts/tts-config.json'), 'utf8')
);

export const PRONUNCIATION_LIMITS = ttsConfig.PRONUNCIATION_LIMITS;
export const PRONUNCIATION_DEFAULTS = ttsConfig.PRONUNCIATION_DEFAULTS || [];

/**
 * A channel entry whose value is the empty string switches off the built-in of
 * the same name. Deleting the key instead restores the built-in, so a channel
 * can turn one off without losing the ability to get it back.
 */
export const DISABLED = '';

/**
 * Entries keyed by match, each `{say, only?, except?}`.
 *
 * `only` and `except` are lists of BCP-47 codes scoping where an entry applies;
 * an entry with neither applies everywhere, which is the case for almost all of
 * them. The scoping exists because these are English acronyms matched as whole
 * words, and a few of them *are* whole words in another supported language —
 * "ty" is "you" in Polish, Czech and Slovak, and "af" is "off" in Afrikaans and
 * Dutch. Word-boundary matching cannot help there; that is precisely why they
 * collide.
 *
 * They are scoped with `except` rather than `only: ['en']` on purpose. Twitch
 * acronyms travel across languages — a German channel's chat is still full of
 * "gg" and "brb" — so restricting the defaults to English channels would break
 * the common case. Scope by demonstrated collision, not by origin.
 */
const DEFAULT_ENTRIES = Object.freeze(
    Object.fromEntries(PRONUNCIATION_DEFAULTS.map(e => [
        e.match,
        Object.freeze({ say: e.say, only: e.only, except: e.except }),
    ]))
);

/**
 * A stored value into `{say, only, except}`, or null if unusable.
 *
 * A bare string is the pre-scoping shape and means "applies everywhere". There
 * is no migration: legacy entries stay readable, exactly as with the ignore list.
 */
function normalizeEntry(value) {
    if (typeof value === 'string') return { say: value };
    if (value && typeof value === 'object' && typeof value.say === 'string') {
        return { say: value.say, only: value.only, except: value.except };
    }
    return null;
}

/** Whether a scoped entry fires for this locale. `only` wins over `except`. */
function entryAppliesTo(entry, locale) {
    const tags = [locale, String(locale).split('-')[0]];
    if (Array.isArray(entry.only) && entry.only.length) {
        return entry.only.some(l => tags.includes(l));
    }
    if (Array.isArray(entry.except) && entry.except.length) {
        return !entry.except.some(l => tags.includes(l));
    }
    return true;
}

// Letters and digits to start, then letters, digits, underscores, apostrophes,
// hyphens and single spaces. Deliberately excludes "." because Firestore splits
// field paths on it, and a key containing one would silently write to the wrong
// nesting. The underscore is there for viewer names such as "freddy_ric0": the
// replace engine counts it as part of a word, so no shorter key matches them.
const MATCH_PATTERN = /^[\p{L}\p{N}][\p{L}\p{N}_'\- ]*$/u;

// C0 and C1 control characters. They are invalid input for a speech model and
// have no sound, so they are removed.
// eslint-disable-next-line no-control-regex
const CONTROL_CHARS = /[\u0000-\u001F\u007F-\u009F]/g;

/**
 * Normalize a user-supplied match key into its canonical stored form.
 * Returns null for anything unusable, so the chat command and the HTTP
 * validator reject on exactly the same rule.
 * @param {string} raw
 * @returns {string | null}
 */
export function normalizeMatchKey(raw) {
    if (typeof raw !== 'string') return null;

    const key = raw
        .replace(CONTROL_CHARS, '')
        .trim()
        .replace(/\s+/g, ' ')
        .toLowerCase();

    if (!key) return null;
    if (key.length > PRONUNCIATION_LIMITS.MAX_MATCH_LENGTH) return null;
    if (key.startsWith('__')) return null; // Firestore reserves this prefix
    if (key.includes('.')) return null;
    if (!MATCH_PATTERN.test(key)) return null;

    return key;
}

/**
 * Validate and normalize the spoken form.
 *
 * A failure returns a catalog key and its parameters rather than English prose:
 * the caller splices the reason into a sentence it has already translated, so an
 * English fragment there would land mid-sentence on a non-English channel.
 *
 * @param {string} raw
 * @returns {{ok: true, value: string} | {ok: false, reasonKey: string, reasonParams?: object}}
 */
export function validateSay(raw) {
    if (typeof raw !== 'string') return { ok: false, reasonKey: 'cmd.pronounce.reason.mustBeText' };

    const say = raw.replace(CONTROL_CHARS, '').trim().replace(/\s+/g, ' ');

    // An empty spoken form would let a message reduce to "", and every caller
    // treats empty text as nothing to say and drops it. Use the remove or off
    // sub-actions for that instead of smuggling it through as a value.
    if (!say) return { ok: false, reasonKey: 'cmd.pronounce.reason.empty' };
    if (say.length > PRONUNCIATION_LIMITS.MAX_SAY_LENGTH) {
        return {
            ok: false,
            reasonKey: 'cmd.pronounce.reason.tooLong',
            reasonParams: { max: PRONUNCIATION_LIMITS.MAX_SAY_LENGTH },
        };
    }

    // A URL in the spoken form would be re-expanded by the URL processor on a
    // later pass, or read out character by character. Built without the global
    // flag: a one-shot test has no use for lastIndex, and reusing the shared
    // URL_REGEX export would leave its lastIndex mutated for other callers.
    if (new RegExp(URL_REGEX.source, 'i').test(say)) {
        return { ok: false, reasonKey: 'cmd.pronounce.reason.containsLink' };
    }

    return { ok: true, value: say };
}

/**
 * Overlay a channel's entries on the built-ins and drop the ones that do not
 * apply to this locale.
 *
 * @param {Record<string, string | {say: string, only?: string[], except?: string[]}>} [channelEntries]
 * @param {string} [locale] BCP-47. Defaults to English, which is what the
 *     pre-scoping behaviour was for every channel.
 * @returns {Record<string, string>} match -> spoken form
 */
export function buildEffectiveMap(channelEntries = {}, locale = DEFAULT_LOCALE) {
    // Null prototype so that a legal match key which happens to name an
    // Object.prototype member ("constructor") cannot resolve through the chain.
    // Callers are then free to use `in` or a bare lookup on the result.
    const merged = Object.assign(Object.create(null), DEFAULT_ENTRIES);

    for (const [key, value] of Object.entries(channelEntries || {})) {
        const entry = normalizeEntry(value);
        // An unusable value must not leave the built-in in place: a channel that
        // wrote a malformed entry meant to change this key, not to keep the
        // default, and silently falling back reads as the write being ignored.
        if (!entry) { delete merged[key]; continue; }

        // A channel override that says nothing about scope inherits the
        // built-in's. `!tts pronounce af = as heck` writes a bare string, and
        // replacing the entry wholesale dropped `except: ["af", "nl"]` with it —
        // so an ordinary Afrikaans "af" started being expanded again, which is
        // the exact collision the scoping exists to prevent, and on a channel
        // with the filter on it turns normal speech into a bleep.
        //
        // The moderator was editing the words, not ruling on which languages the
        // rule belongs in; they have no reason to know the scope is there. A
        // channel that does want it everywhere can say so with an explicit
        // `only`/`except`, which still wins here.
        const builtIn = DEFAULT_ENTRIES[key];
        const scoped = entry.only === undefined && entry.except === undefined && builtIn;
        merged[key] = scoped
            ? { say: entry.say, only: builtIn.only, except: builtIn.except }
            : entry;
    }

    const out = Object.create(null);
    for (const [key, entry] of Object.entries(merged)) {
        if (entry.say === DISABLED) continue;
        if (!entryAppliesTo(entry, locale)) continue;
        out[key] = entry.say;
    }
    return out;
}

// Compiled rules are memoized on the identity of the channel's pronunciations
// object. The Firestore snapshot listener rebuilds the whole config object on
// every write, so a new identity is exactly the signal that the rules are
// stale; keying by channel name instead would serve stale rules forever.
//
// A WeakMap rather than a single slot, because the bot serves many channels at
// once and their messages interleave. A one-entry cache would be invalidated by
// every message from a different channel, recompiling the whole dictionary
// (object merge, longest-first sort, regex build) each time.
//
// Channels with no overrides of their own share a rule set per locale, rather
// than compiling one per config object. This is the common case by a wide
// margin.
//
// Both caches are keyed by locale as well as by source, and that is load-bearing
// rather than tidiness: the entries a channel gets now depend on its language,
// so a cache keyed on the pronunciations object alone would hand every channel
// sharing it whichever language happened to compile first. The profanity module
// already keys its cache on the language combination for the same reason.
let overrideRules = new WeakMap();
let defaultRules = new Map();

/**
 * Compiled rule set for a channel, or null when there is nothing to apply.
 *
 * The locale is derived from the config rather than passed in, so no call site
 * can forget it and silently get English scoping.
 *
 * @param {object} channelConfig A full config from getTtsState.
 * @returns {{re: RegExp, map: Map<string, string>, size: number} | null}
 */
export function getPronunciationRules(channelConfig) {
    if (!channelConfig || channelConfig.pronunciationEnabled === false) return null;

    const locale = resolveChannelLocale(channelConfig);
    const source = channelConfig.pronunciations;

    if (!source || Object.keys(source).length === 0) {
        if (!defaultRules.has(locale)) {
            defaultRules.set(locale, compileRules(buildEffectiveMap({}, locale)));
        }
        return defaultRules.get(locale);
    }

    let byLocale = overrideRules.get(source);
    if (!byLocale) {
        byLocale = new Map();
        overrideRules.set(source, byLocale);
    }
    if (!byLocale.has(locale)) {
        byLocale.set(locale, compileRules(buildEffectiveMap(source, locale)));
    }
    return byLocale.get(locale);
}

// The rules for a name, memoized like overrideRules: by source, then by locale.
let nameRules = new WeakMap();

/**
 * Compiled rule set for a viewer name in an announcement, or null.
 *
 * Only the entries the channel wrote apply to a name. The built-ins are chat
 * acronyms, and a viewer whose name is "gg" or "wtf" must keep that name.
 *
 * @param {object} channelConfig A full config from getTtsState.
 * @returns {{re: RegExp, map: Map<string, string>, size: number} | null}
 */
export function getNamePronunciationRules(channelConfig) {
    if (!channelConfig || channelConfig.pronunciationEnabled === false) return null;
    const source = channelConfig.pronunciations;
    if (!source || typeof source !== 'object' || Object.keys(source).length === 0) return null;

    const locale = resolveChannelLocale(channelConfig);
    let byLocale = nameRules.get(source);
    if (!byLocale) {
        byLocale = new Map();
        nameRules.set(source, byLocale);
    }
    if (!byLocale.has(locale)) {
        // buildEffectiveMap settles the scope and the disabled entries. The
        // built-ins the channel did not touch are then left out.
        const effective = buildEffectiveMap(source, locale);
        const own = Object.create(null);
        for (const key of Object.keys(source)) {
            if (key in effective) own[key] = effective[key];
        }
        byLocale.set(locale, compileRules(own));
    }
    return byLocale.get(locale);
}

// The parameters of an announcement that carry the name of a person.
const NAME_PARAMS = ['user', 'recipient'];

/**
 * Wrap a translator so that the names in an announcement are spoken as the
 * channel's pronunciation entries say. Announcement text is built from a
 * catalog template and never goes through formatTtsText, so without this a
 * channel entry for a viewer name applied to chat text only.
 *
 * The rewrite is on the name alone, before it enters the template. The words of
 * the template and the viewer's own message are not touched here, so no text
 * is rewritten twice.
 *
 * @param {(key: string, params?: object) => string} t
 * @param {object} channelConfig A full config from getTtsState.
 * @returns {(key: string, params?: object) => string}
 */
export function withSpokenNames(t, channelConfig) {
    const rules = getNamePronunciationRules(channelConfig);
    if (!rules) return t;
    return (key, params) => {
        if (!params) return t(key, params);
        let spoken = params;
        for (const name of NAME_PARAMS) {
            if (typeof params[name] !== 'string') continue;
            const rewritten = applyRewrites(params[name], rules);
            if (rewritten === params[name]) continue;
            if (spoken === params) spoken = { ...params };
            spoken[name] = rewritten;
        }
        return t(key, spoken);
    };
}

/** Exported for tests, which need to defeat the memo between cases. */
export function _resetPronunciationMemo() {
    overrideRules = new WeakMap();
    defaultRules = new Map();
    nameRules = new WeakMap();
}
