// src/lib/emotes/emoteDescriberApi.js
// Gemini Vision API integration for emote descriptions.
// Responsibilities: client init, single-emote describe, batch-emote describe.
import { GoogleGenAI } from '@google/genai';
import { withTimeout } from '../timeUtils.js';
import config from '../../config/index.js';
import logger from '../logger.js';
import { platformDisplayName } from '../platform.js';
import { getCachedDescription, cacheDescription } from './emoteCache.js';
import { DEFAULT_LOCALE, languageNameForLocale } from '../../i18n/index.js';
import { fetchEmoteImage, fetchAnimatedEmoteFrames } from './emoteImageFetcher.js';
import { isEmoteSrc } from '../../components/tts/cardParts.js';

// Limits for an emote image that is fetched from a URL a chat platform gave.
const EMOTE_FETCH_TIMEOUT_MS = 5000;
const EMOTE_IMAGE_MAX_BYTES = 5 * 1024 * 1024;

/**
 * True if the bot may fetch this emote image: an HTTPS URL on an emote host
 * (cardParts.EMOTE_HOSTS), or on youtube.com, which serves the standard YouTube
 * emojis that the card does not show.
 */
function isFetchableEmoteUrl(src) {
    if (isEmoteSrc(src)) return true;
    if (typeof src !== 'string' || src.length > 2048) return false;
    try {
        const url = new URL(src);
        if (url.protocol !== 'https:' || url.username || url.password || url.port) return false;
        return url.hostname === 'youtube.com' || url.hostname.endsWith('.youtube.com');
    } catch {
        return false;
    }
}

const { geminiModel, timeoutMs, animatedTimeoutMs } = config.emote;

// System instruction applied to all emote description calls.
// Establishes accessibility framing and guards against common model failures.
// Platform-generic: per-emote prompts specify 'Twitch emote' or 'YouTube emote'.
const SYSTEM_INSTRUCTION = `You are an accessibility assistant that describes chat emotes for text-to-speech. Your goal is precise, natural-sounding visual descriptions.

Rules:
- Reply with ONLY the short description — no preamble, no quotes, no trailing punctuation.
- Do not output the emote's raw alphanumeric string verbatim (e.g. do not say "parfai14Parfait" or "LUL"). You may use meaningful English words embedded in the name (e.g. "parfait dessert" from "parfai14Parfait" is fine), but do not begin your reply with the full emote token itself.
- When describing pride flags, always name the specific flag rather than generic terms. Examples: "rainbow Pride flag", "bisexual Pride flag", "transgender Pride flag", "lesbian Pride flag", "pansexual Pride flag", "nonbinary Pride flag", "asexual Pride flag". These are important cultural identifiers and accurate naming is essential for accessibility.`;

/**
 * The clause that tells the model which language to answer in.
 *
 * Descriptions are generated natively in the target language rather than
 * translated afterwards: these are two to six words with no surrounding
 * context, which is far too little for a translation pass to get right.
 */
function languageClause(locale) {
    if (!locale || locale === DEFAULT_LOCALE) return '';
    const name = languageNameForLocale(locale);
    if (!name) return '';
    return ` Reply in ${name}, not English.`;
}

let genAI = null;

/**
 * Initialize the Gemini client.
 * Call once during bot startup if GEMINI_API_KEY is available.
 * @param {string} apiKey
 * @returns {boolean}
 */
export function initGeminiClient(apiKey) {
    if (!apiKey) {
        logger.warn('GEMINI_API_KEY not set — emote description feature disabled');
        return false;
    }
    try {
        genAI = new GoogleGenAI({ apiKey });
        logger.info('Gemini client initialized for emote description');
        return true;
    } catch (error) {
        logger.error({ err: error }, 'Failed to initialize Gemini client');
        return false;
    }
}

/**
 * Check if the Gemini client is ready for use.
 * @returns {boolean}
 */
export function isGeminiAvailable() {
    return genAI !== null;
}

/**
 * The shared client, for other small Gemini calls (rewardMatcherApi.js) so a
 * deployment configures one key in one place. null until initGeminiClient ran.
 * @returns {import('@google/genai').GoogleGenAI | null}
 */
export function getGeminiClient() {
    return genAI;
}

/**
 * Build a context-aware emote prompt prefix.
 * @param {string} emoteName
 * @param {string | null} ownerName
 * @param {string} [platform='twitch'] - A PLATFORM_* constant (src/lib/platform.js)
 * @returns {string}
 */
function buildEmoteContext(emoteName, ownerName, platform = 'twitch') {
    const platformLabel = platformDisplayName(platform);
    if (ownerName) {
        return `${platformLabel} emote "${emoteName}" from ${ownerName}'s channel`;
    }
    return `${platformLabel} emote "${emoteName}"`;
}

/**
 * Describe a single emote using Gemini vision.
 * For animated emotes, extracts multiple frames via sharp and sends them as a sequence.
 * @param {string} emoteId
 * @param {string} emoteName
 * @param {string | null} [ownerName]
 * @param {boolean} [isAnimated=false]
 * @param {string} [ownerId]
 * @param {string} [platform='twitch'] - A PLATFORM_* constant (src/lib/platform.js)
 * @returns {Promise<string | null>}
 * @param {string} [locale] - BCP-47 tag; the prompt asks for a reply in this language.
 */
export async function describeSingleEmote(emoteId, emoteName, ownerName = null, isAnimated = false, ownerId = null, platform = 'twitch', locale = DEFAULT_LOCALE) {
    const cached = await getCachedDescription(emoteId, locale);
    if (cached) return cached;

    if (!genAI) return null;

    let imageParts = null;
    let animatedSuccess = false;

    if (isAnimated) {
        const frames = await fetchAnimatedEmoteFrames(emoteId);
        if (frames && frames.length >= 1) {
            imageParts = frames.map(frame => ({
                inlineData: { mimeType: frame.mimeType, data: frame.data.toString('base64') },
            }));
            animatedSuccess = true;
        }
    }

    if (!imageParts) {
        const imageData = await fetchEmoteImage(emoteId);
        if (!imageData) {
            logger.info({ emoteId, emoteName }, 'Emote image fetch failed — cannot describe');
            return null;
        }
        imageParts = [{
            inlineData: { mimeType: imageData.mimeType, data: imageData.data.toString('base64') },
        }];
    }

    try {
        const emoteContext = buildEmoteContext(emoteName, ownerName, platform);
        const prompt = animatedSuccess
            ? `This is a vertical animation strip of the ${emoteContext} — all frames are stacked top-to-bottom in sequence. Describe what happens across the animation in 2-6 words for text-to-speech. Use the emote name and channel name as clues to identify the subject — but do not echo the raw emote token verbatim in your reply (individual meaningful words from the name are fine). Focus on the action or transformation depicted. Be concise. No word "emote".${languageClause(locale)}`
            : `Describe this ${emoteContext} in 2-6 words for text-to-speech. Use the emote name and channel name as clues to identify the subject — but do not echo the raw emote token verbatim in your reply (individual meaningful words from the name are fine). Focus on what it visually depicts. Be concise. No word "emote".${languageClause(locale)}`;

        const contents = [...imageParts, { text: prompt }];
        const effectiveTimeout = animatedSuccess ? animatedTimeoutMs : timeoutMs;

        const response = await withTimeout(
            genAI.models.generateContent({
                model: geminiModel,
                contents,
                config: {
                    systemInstruction: SYSTEM_INSTRUCTION,
                    responseMimeType: 'application/json',
                    responseJsonSchema: {
                        type: 'object',
                        properties: {
                            description: { type: 'string', description: 'A 2-6 word visual description of the emote, suitable for text-to-speech.' },
                        },
                        required: ['description'],
                    },
                },
            }),
            effectiveTimeout,
            'Gemini timeout',
        );

        const parsed = JSON.parse(response.text);
        const description = parsed?.description?.trim().replace(/[.!?,;:]+$/g, '');
        if (description) {
            cacheDescription(emoteId, description, emoteName, ownerId, locale);
            logger.debug({ emoteId, emoteName, ownerName, isAnimated, animatedSuccess, description }, 'Emote described by Gemini');
            return description;
        }
        return null;
    } catch (error) {
        logger.info({ err: error.message, emoteId, emoteName, isAnimated }, 'Gemini emote description failed');
        return null;
    }
}

/**
 * Describe multiple emotes in a single Gemini vision call.
 * Animated and static emotes are sent in separate parallel calls with dedicated prompts.
 * @param {Array<[string, string, string|null, boolean, string|null]>} emoteEntries - [emoteId, emoteName, ownerName, isAnimated, ownerId]
 * @param {string} [platform='twitch'] - A PLATFORM_* constant (src/lib/platform.js)
 * @returns {Promise<Map<string, string>>} Map of emoteId -> description
 * @param {string} [locale] - BCP-47 tag; the prompt asks for a reply in this language.
 */
export async function describeBatchEmotes(emoteEntries, platform = 'twitch', locale = DEFAULT_LOCALE) {
    const results = new Map();
    if (!genAI || emoteEntries.length === 0) return results;

    // Separate cached vs uncached
    const uncached = [];
    for (const [emoteId, emoteName, ownerName, isAnimated, ownerId] of emoteEntries) {
        const cached = await getCachedDescription(emoteId, locale);
        if (cached) {
            results.set(emoteId, cached);
        } else {
            uncached.push([emoteId, emoteName, ownerName, isAnimated, ownerId]);
        }
    }

    if (uncached.length === 0) return results;

    // Fetch all images in parallel
    const images = await Promise.all(
        uncached.map(async ([emoteId, , , isAnimated]) => {
            if (isAnimated) {
                const frames = await fetchAnimatedEmoteFrames(emoteId);
                if (frames && frames.length >= 1) return { frames, isAnimated: true };
            }
            const staticImg = await fetchEmoteImage(emoteId);
            return staticImg ? { frames: [staticImg], isAnimated: false } : null;
        })
    );

    // Filter to emotes with successful image fetches
    const withImages = [];
    for (let i = 0; i < uncached.length; i++) {
        if (images[i]) {
            withImages.push({
                emoteId: uncached[i][0],
                emoteName: uncached[i][1],
                ownerName: uncached[i][2],
                imageFrames: images[i].frames,
                isAnimated: images[i].isAnimated,
                ownerId: uncached[i][4],
            });
        } else {
            logger.info({ emoteId: uncached[i][0], emoteName: uncached[i][1] }, 'Emote image fetch failed — cannot describe');
        }
    }

    if (withImages.length === 0) return results;

    const staticEmotes = withImages.filter(e => !e.isAnimated);
    const animatedEmotes = withImages.filter(e => e.isAnimated);

    /**
     * Send a single Gemini batch call for a group of emotes.
     * @param {Array} group
     * @param {string} promptText
     * @param {number} baseTimeoutMs
     */
    const describeBatch = async (group, promptText, baseTimeoutMs) => {
        if (group.length === 0) return;

        const contentParts = [];
        for (const emote of group) {
            for (const frame of emote.imageFrames) {
                contentParts.push({
                    inlineData: { mimeType: frame.mimeType, data: frame.data.toString('base64') },
                });
            }
        }

        const emoteList = group.map((e, i) => {
            const context = buildEmoteContext(e.emoteName, e.ownerName, platform);
            const frameHint = e.isAnimated ? ` (${e.imageFrames.length} sequential frames shown)` : '';
            return `${i} — ${context}${frameHint}`;
        }).join('\n');
        contentParts.push({ text: `${promptText}\n${emoteList}` });

        try {
            const batchTimeout = Math.max(baseTimeoutMs, group.length * 2000 + 5000);
            const response = await withTimeout(
                genAI.models.generateContent({
                    model: geminiModel,
                    contents: contentParts,
                    config: {
                        systemInstruction: SYSTEM_INSTRUCTION,
                        responseMimeType: 'application/json',
                        responseJsonSchema: {
                            type: 'object',
                            properties: {
                                emotes: {
                                    type: 'array',
                                    description: 'One entry per emote in the same order as the input list.',
                                    items: {
                                        type: 'object',
                                        properties: {
                                            index: { type: 'integer', description: 'Zero-based index matching the emote list.' },
                                            description: { type: 'string', description: 'A 2-6 word visual description of the emote, suitable for text-to-speech.' },
                                        },
                                        required: ['index', 'description'],
                                    },
                                },
                            },
                            required: ['emotes'],
                        },
                    },
                }),
                batchTimeout,
                'Gemini batch timeout',
            );

            const parsed = JSON.parse(response.text);
            if (Array.isArray(parsed?.emotes)) {
                for (const entry of parsed.emotes) {
                    const idx = entry?.index;
                    const desc = entry?.description?.trim().replace(/[.!?,;:]+$/g, '');
                    if (typeof idx === 'number' && idx >= 0 && idx < group.length && desc) {
                        const emoteId = group[idx].emoteId;
                        cacheDescription(emoteId, desc, group[idx].emoteName, group[idx].ownerId, locale);
                        results.set(emoteId, desc);
                    }
                }
            }
        } catch (error) {
            logger.info({ err: error.message, emoteCount: group.length }, 'Batch Gemini emote description failed');
        }
    };

    const platformLabel = platformDisplayName(platform);
    const staticPrompt = `Describe each ${platformLabel} emote below in 2-6 words for text-to-speech. Use the emote name and channel name as clues to identify the subject — but do not echo the raw emote token verbatim in your reply (individual meaningful words from the name are fine). Focus on what it visually depicts. Be concise. No word "emote".${languageClause(locale)}`;
    const animatedPrompt = `Each emote below is animated — you are seeing sequential frames from its animation. Describe what happens across each animation in 2-6 words for text-to-speech. Use the emote name and channel name as clues to identify the subject — but do not echo the raw emote token verbatim in your reply (individual meaningful words from the name are fine). Focus on the action or transformation depicted. Be concise. No word "emote".${languageClause(locale)}`;

    await Promise.all([
        describeBatch(staticEmotes, staticPrompt, timeoutMs),
        describeBatch(animatedEmotes, animatedPrompt, animatedTimeoutMs),
    ]);

    logger.debug({ static: staticEmotes.length, animated: animatedEmotes.length, described: results.size - (emoteEntries.length - uncached.length) }, 'Batch emote description complete');

    return results;
}

/**
 * Describe an emote by fetching its image directly from a URL (e.g. YouTube CDN).
 * Unlike describeSingleEmote which uses Twitch CDN patterns, this accepts an
 * arbitrary image URL. Used by the YouTube emote processor.
 * @param {string} imageUrl - Full URL to the emote image
 * @param {string} cacheKey - Key for the description cache (sanitized URL hash)
 * @param {string} emoteName - Display name / label for the emote
 * @param {string} [platform='youtube'] - Platform label for the prompt
 * @returns {Promise<string | null>}
 * @param {string} [locale] - BCP-47 tag; the prompt asks for a reply in this language.
 */
export async function describeEmoteFromUrl(imageUrl, cacheKey, emoteName, platform = 'youtube', locale = DEFAULT_LOCALE) {
    const cached = await getCachedDescription(cacheKey, locale);
    if (cached) return cached;

    if (!genAI) return null;

    try {
        const url = imageUrl.startsWith('//') ? `https:${imageUrl}` : imageUrl;
        // The URL comes from a chat platform. The bot fetches only HTTPS images on
        // the emote hosts, also after a redirect, and only up to a size limit.
        if (!isFetchableEmoteUrl(url)) {
            logger.debug({ emoteName, platform }, 'Emote image URL is not on an emote host; not fetched');
            return null;
        }
        const response = await fetch(url, { signal: AbortSignal.timeout(EMOTE_FETCH_TIMEOUT_MS) });
        if (!response.ok) {
            logger.debug({ imageUrl, status: response.status }, 'YouTube emote image fetch failed');
            return null;
        }
        if (response.url && !isFetchableEmoteUrl(response.url)) {
            logger.debug({ emoteName, platform }, 'Emote image redirected off the emote hosts; not read');
            return null;
        }
        if (Number(response.headers.get('content-length')) > EMOTE_IMAGE_MAX_BYTES) {
            logger.debug({ emoteName, platform }, 'Emote image is too large; not read');
            return null;
        }
        const arrayBuffer = await response.arrayBuffer();
        if (arrayBuffer.byteLength > EMOTE_IMAGE_MAX_BYTES) return null;
        const contentType = response.headers.get('content-type') || 'image/png';
        const imagePart = {
            inlineData: { mimeType: contentType, data: Buffer.from(arrayBuffer).toString('base64') },
        };

        const emoteContext = buildEmoteContext(emoteName, null, platform);
        const prompt = `Describe this ${emoteContext} in 2-6 words for text-to-speech. Use the emote name as a clue to identify the subject — but do not echo the raw emote token verbatim in your reply (individual meaningful words from the name are fine). Focus on what it visually depicts. Be concise. No word "emote".${languageClause(locale)}`;

        const result = await withTimeout(
            genAI.models.generateContent({
                model: geminiModel,
                contents: [imagePart, { text: prompt }],
                config: {
                    systemInstruction: SYSTEM_INSTRUCTION,
                    responseMimeType: 'application/json',
                    responseJsonSchema: {
                        type: 'object',
                        properties: {
                            description: { type: 'string', description: 'A 2-6 word visual description of the emote, suitable for text-to-speech.' },
                        },
                        required: ['description'],
                    },
                },
            }),
            timeoutMs,
            'Gemini timeout',
        );

        const parsed = JSON.parse(result.text);
        const description = parsed?.description?.trim().replace(/[.!?,;:]+$/g, '');
        if (description) {
            cacheDescription(cacheKey, description, emoteName, undefined, locale);
            logger.debug({ cacheKey, emoteName, platform, description }, 'YouTube emote described by Gemini');
            return description;
        }
        return null;
    } catch (error) {
        logger.info({ err: error.message, imageUrl, emoteName }, 'Gemini YouTube emote description failed');
        return null;
    }
}
