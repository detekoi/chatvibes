# Pronunciation and Profanity

- **Pronunciation entries can be scoped by language.** An entry may carry `only` or `except`
  (BCP-47 lists); with neither it applies everywhere, which is true of all but four built-ins,
  so there was no migration. Channel overrides accept the same shape — a bare string is the
  legacy form and means "everywhere", as with the ignore list. Scoping exists because these
  are English acronyms matched as **whole words**, and a few are ordinary words elsewhere:
  `ty` is "you" in Polish, Czech and Slovak, and `af` is "off" in Afrikaans and Dutch, where it
  also injects profanity into a normal sentence. Word boundaries cannot help — being a whole
  word is exactly the problem. They use `except` rather than `only: ["en"]` deliberately:
  Twitch acronyms travel, and a German channel's chat is still full of `gg` and `brb`, so
  scope by demonstrated collision rather than by origin. `scripts/audit-pronunciation-collisions.js`
  shortlists candidates for a human; see `docs/pronunciation-probe-results.md`.
  **Scope only entries whose local meaning differs.** The audit also surfaces tokens whose
  local reading means the *same* thing (`gm` as "Guten Morgen", `np` as "nema problema") —
  those are English loanwords in the local chat, the expansion is faithful, and scoping them
  would leave the bare acronym to be read out as letters. `np` is both at once: "na przykład"
  in Polish is a real collision, "nema problema" in Croatian is not, and only `pl` is scoped.
- **`getPronunciationRules` caches by locale as well as by source object**, and that is
  load-bearing. Channels with no overrides share one rule set, so a cache keyed on the
  `pronunciations` object alone would hand every such channel whichever language compiled
  first. `src/lib/profanity/index.js` keys its cache on the language combination for the same
  reason. The locale is derived inside the function from the config, so no call site can
  forget to pass it.
- **Names in announcements use the channel's entries only.** An announcement ("X redeemed Y",
  a watch streak, a sub, a raid) comes from a catalog template and does not go through
  `formatTtsText`. Until 2026-12-07 a channel entry for a viewer name thus applied to chat text
  only, and the announcement read the name as the model chose. The handlers now wrap the
  translator with `withSpokenNames` (`pronunciation.js`), which rewrites the `user` and
  `recipient` parameters before they enter the template. The built-ins do not apply to a name:
  a viewer whose name is `gg` keeps that name. The reward title and the words of the template
  are not rewritten. A new announcement handler must wrap its translator the same way.
  The spotlight line ("X says: ...") and the YouTube announcements are wrapped too.
- **A match key can contain an underscore**, for viewer names such as `freddy_ric0`. The replace
  engine counts `_` as part of a word, so no shorter key matches inside such a name. A key still
  starts with a letter or a digit. The rule is mirrored by hand in `chatvibes-web-ui`
  (`functions/src/services/pronunciation.ts`). Change both together.
- **Pronunciation dictionary** (`src/lib/textRewrite/`): a built-in list of Twitch acronyms
  (`PRONUNCIATION_DEFAULTS` in `tts-config.json`) merged with per-channel overrides stored in the
  `pronunciations` map on the channel config. A channel entry with an empty value switches off the
  built-in of the same name; deleting the key restores it.
  - The list was first made from a probe of MiniMax (`docs/pronunciation-probe-results.md`).
    It was checked against Gemini on 2026-11-14 with the `slang` group of
    `scripts/probe-gemini-tts.js`. Without the dictionary, Gemini spells most acronyms as
    letters ("T B H", "N G L") and misreads some (`hmu` as "harm you", `smh` as "smash",
    `wb` as "Duby"). It expands only a few correctly (`idk`, `wdym`, `nvm`, `omg`, `wtf`).
    The dictionary is thus still necessary.
  - The laugh acronyms are not in the list: `lol`, `lmao`, `lmfao`, `rofl` and `roflmao`.
    Gemini turns them into a real laugh, which sounds better than the words.
  - Pin an acronym if its expansion carries profanity, even when the model expands it
    correctly. The profanity filter runs on the text that the bot sends. When the model does
    the expansion, the profane words exist only in the audio, after the filter. Gemini reads
    `wtf` in full. The expansion by the model also changes between renders, so do not rely
    on it.
  - Matching is case-insensitive and single-pass, so an expansion is never re-scanned by another
    rule. Word boundaries use `\p{L}\p{N}` lookarounds rather than `\b`, which is ASCII-only.
    **A change of script is a boundary too**: Kana and Kanji are `\p{L}`, so without that a
    Latin term never matched inside Japanese text — and since Japanese has no spaces, that is
    how the language is written, meaning a Japanese-scoped entry would have fired only when a
    viewer happened to add spaces around it. `それkwskで` now expands; `xkwsk` still does not.
  - The terms of a spaced script share one pair of lookarounds for each run of neighboring
    terms in the sorted order. The matches do not change, because each pair tests the same
    position for every term in its run. Do not put a pair on each term again. A character
    outside Latin-1, for example an emoji, makes V8 compile a second form of the regex. With
    one pair for each term, that form compiled the Unicode classes again for each term. With
    179 terms, the first such message took 6 seconds, and each later one took 6 ms.
  - **Rules run on the gaps between URLs; the URLs are copied through untouched.** They used
    to be swapped for a sentinel-wrapped index and the whole string rewritten in one pass,
    which put that index in band with the text being matched — a rule whose key was a digit
    (`!tts pronounce 1 = one` is accepted, since a match key may start with `\p{N}`) rewrote
    the index inside its own placeholder, and both the URL and the restore were lost, leaving
    private-use characters in the audio. Splitting has no in-band encoding to corrupt.
  - Gemini has no pronunciation parameter. The dictionary is the only control.
- Sound tags (`src/lib/textRewrite/soundTags.js`): Gemini turns a tag such as `<laugh>`
  or `<scream>` into the real sound. It also acts on the older `(laughs)` spelling. Viewers
  can type these tags, and every tag works by default. A channel can turn single tags off
  (`disabledSoundTags`, `!tts tags off <tag>`, or the dashboard). `ttsQueue.enqueue` removes
  a disabled tag in both spellings before the profanity filter runs. The tag list is
  `SOUND_TAGS` in `tts-config.json`.
- **Profanity filter** (`src/lib/profanity/`): off by default, per channel. Word lists for all 40
  `languageBoost` values are hand-authored in `profanityLists.json` and validated by
  `tests/unit/profanityLists.test.js`. Substitution, not bleeping — an empty replacement would let
  a message reduce to `""`, which every caller drops silently instead of speaking.
  - Applied in `ttsQueue.enqueue`, not `formatTtsText`, because a viewer can override
    `languageBoost` for their own messages and that is only resolved there. When the viewer's
    language differs from the channel's, both lists apply.
  - **English is always in the active rule set**, whatever the channel language. The pronunciation
    dictionary is English-only and runs everywhere, so a Spanish channel still gets "let's fucking
    go" out of `lfg`; loading only the Spanish list would send that through untouched.
  - `languageBoost: 'auto'` (the default) uses the English list; language cannot be detected per
    message.
  - The English list also matches each single-word term with one space inside it, for example
    `bi tch`. The filter matches whole words, so a viewer can split a term to get it past the
    filter. The speech model then reads the two halves as one word.
    `scripts/generate-profanity-splits.js` writes these forms to `profanitySplits.json`. Only
    terms of four or more letters get splits, because a shorter term splits into fragments of
    normal chat, for example `a ss`.
  - When both halves are real words in `/usr/share/dict/words`, the script drops the split. For
    example, `who re` is in "who re-entered", and `s hit` is in "let's hit". A lone `s`, `t`,
    `d` or `m` on the left counts as a word, because chat writes them after an apostrophe.
    The script keeps a short list of rare word pairs, for example `nig ger`. The dropped
    splits are in the file too, so that you can read them in the diff.
  - If you change the English list, run `node scripts/generate-profanity-splits.js` again.
    The bot and the tests read only the JSON file, so neither one needs the word list.
    When the file does not agree with the list, `tests/unit/profanitySplits.test.js` fails.
  - Slurs map to the literal word `"slur"` rather than a milder insult — a softened slur still
    lands as the thing it was. English only so far.
  - For scripts written without spaces (Han, Kana, Thai, Lao, Khmer, Myanmar) the `\p{L}`
    lookarounds are the wrong boundary test, since neighbouring characters are letters even at a
    real word edge. Those terms are matched bare and validated against `Intl.Segmenter` word
    boundaries instead, which is what separates 你在**操**什么 (filter it) from **操作**系统
    ("operating system", leave it). Segmentation is computed lazily, so English channels pay
    nothing for it.
