// tests/unit/spokenNames.test.js
// A channel's pronunciation entries apply to the names in an announcement.
// Announcement text comes from a catalog template, not from formatTtsText, so
// the names take their own pass.

import {
    withSpokenNames,
    getNamePronunciationRules,
    normalizeMatchKey,
    _resetPronunciationMemo,
} from '../../src/lib/textRewrite/pronunciation.js';
import { getTranslator } from '../../src/i18n/index.js';

const t = getTranslator('en');
const config = (pronunciations, extra = {}) => ({ languageBoost: 'English', pronunciations, ...extra });

beforeEach(() => _resetPronunciationMemo());

describe('withSpokenNames', () => {
    test('a channel entry changes the name in a redemption announcement', () => {
        const spoken = withSpokenNames(t, config({ freddyric0: 'freddyrico' }));
        const text = spoken('announce.redemption', { user: 'FreddyRic0', reward: 'Laundry Day' });
        expect(text).toContain('freddyrico');
        expect(text).not.toContain('FreddyRic0');
        expect(text).toContain('Laundry Day');
    });

    test('a channel entry changes the name in a watch streak announcement', () => {
        const spoken = withSpokenNames(t, config({ freddyric0: 'freddyrico' }));
        expect(spoken('announce.watchStreak', { user: 'FreddyRic0', count: 85 })).toContain('freddyrico');
    });

    test('the recipient of a gift is rewritten too', () => {
        const spoken = withSpokenNames(t, config({ freddyric0: 'freddyrico' }));
        const text = spoken('announce.sub.gift.single', { user: 'Someone', tier: '', recipient: 'FreddyRic0' });
        expect(text).toContain('freddyrico');
    });

    test('a built-in acronym does not change a name', () => {
        const spoken = withSpokenNames(t, config({ freddyric0: 'freddyrico' }));
        const plain = t('announce.follow', { user: 'gg' });
        expect(spoken('announce.follow', { user: 'gg' })).toBe(plain);
    });

    test('the reward title is not rewritten', () => {
        const spoken = withSpokenNames(t, config({ laundry: 'washing' }));
        const params = { user: 'Viewer', reward: 'Laundry Day' };
        expect(spoken('announce.redemption', params)).toBe(t('announce.redemption', params));
    });

    test('the caller\'s parameters are not changed', () => {
        const params = { user: 'FreddyRic0', reward: 'Laundry Day' };
        withSpokenNames(t, config({ freddyric0: 'freddyrico' }))('announce.redemption', params);
        expect(params.user).toBe('FreddyRic0');
    });

    test('a channel without entries gets the translator back', () => {
        expect(withSpokenNames(t, config(undefined))).toBe(t);
        expect(withSpokenNames(t, config({}))).toBe(t);
    });

    test('pronunciationEnabled false turns the pass off', () => {
        expect(withSpokenNames(t, config({ freddyric0: 'freddyrico' }, { pronunciationEnabled: false }))).toBe(t);
    });

    test('a disabled entry does nothing', () => {
        expect(getNamePronunciationRules(config({ gg: '' }))).toBeNull();
    });
});

describe('a name with an underscore', () => {
    test('normalizeMatchKey accepts it', () => {
        expect(normalizeMatchKey('Freddy_Ric0')).toBe('freddy_ric0');
    });

    test('a key that starts with an underscore is still refused', () => {
        expect(normalizeMatchKey('_freddy')).toBeNull();
        expect(normalizeMatchKey('__name__')).toBeNull();
    });

    test('the entry changes the whole name', () => {
        const spoken = withSpokenNames(t, config({ freddy_ric0: 'freddy rico' }));
        expect(spoken('announce.follow', { user: 'Freddy_Ric0' })).toBe(t('announce.follow', { user: 'freddy rico' }));
    });

    test('a shorter key does not match inside the name', () => {
        const spoken = withSpokenNames(t, config({ ric0: 'rico' }));
        expect(spoken('announce.follow', { user: 'Freddy_Ric0' })).toBe(t('announce.follow', { user: 'Freddy_Ric0' }));
    });
});

describe('spotlight', () => {
    test('the name is rewritten and the message is not', () => {
        const spoken = withSpokenNames(t, config({ freddyric0: 'freddyrico' }));
        const text = spoken('announce.spotlight', { user: 'FreddyRic0', message: 'hi from FreddyRic0' });
        expect(text).toBe(t('announce.spotlight', { user: 'freddyrico', message: 'hi from FreddyRic0' }));
    });
});
