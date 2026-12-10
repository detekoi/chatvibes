# CLAUDE.md

WildcatTTS: a Twitch and AltStream (and YouTube) text-to-speech bot. It receives chat over EventSub webhooks (AltStream: signed proxy webhooks),
synthesises speech (Gemini TTS, streamed as raw PCM) and pushes the audio over a WebSocket
to a browser player, usually an OBS browser source. Configuration lives in Firestore and is
edited from chat (`!tts …`) or the web dashboard (`../chatvibes-web-ui`).

This file holds the rules. The reasoning behind them — what broke, what was rejected, which
backfills ran — is in `docs/`. **Read the matching doc before changing a subsystem**; most of
these rules exist because the obvious implementation was already tried and failed.

## Commands

```bash
npm start                 # node src/bot.js
npm test                  # jest (ESM, needs the NODE_OPTIONS the script sets)
npm run lint
npm run sync-constants    # copy tts-config.json and locales.json to the web UI
npm run translate         # regenerate i18n catalogs; by hand, never in CI
```

## Flow

1. The elected leader subscribes each active channel to EventSub (`src/components/twitch/`).
2. `eventsub.js` receives the webhook, dedups it, forwards it to the instance that owns the
   channel if that is another one, and hands chat to `chatHandler.js`.
3. `commandProcessor` runs `!tts` commands; otherwise the channel's mode decides if it is speech.
4. `ttsQueue.enqueue` resolves per-viewer settings, rewrites the text (pronunciation, profanity)
   and queues it; `ttsService.js` synthesises.
5. `web/server.js` streams the audio to `web/public/tts-player.js`.
6. Chat replies go through `src/lib/chatSender.js`, which honors `botRespondsInChat`.

YouTube chat arrives from `yt-chat-proxy` via `src/components/youtube/ytChatClient.js`.
AltStream chat and events arrive from the same proxy as signed webhooks on `POST /altstream/event`
(`src/components/altstream/webhook.js`). Chat goes to `altstream/chatHandler.js`, the rest to `altstream/events.js`.

## Key files

- `src/components/tts/` — `ttsService.js` (the Gemini provider), `ttsQueue.js`, `ttsState.js`
  (config reads and writes), `ttsConstants.js` (`DEFAULT_TTS_SETTINGS`), `tts-config.json`,
  `styleBuilder.js` (settings to style text), `voiceResolver.js` and `gemini-voices.json`
  (the voice catalog, and the map from old MiniMax IDs)
- `src/components/commands/` — `commandProcessor.js`, `handlers/tts.js` (dispatch map), one file
  per `!tts` subcommand under `tts/`
- `src/lib/textRewrite/`, `src/lib/profanity/` — pronunciation dictionary, profanity filter
- `src/lib/spotlight/`: spotlight mode, `spotlightBuffer.js` (batches), `spotlightRouter.js` (the model call),
  `spotlightPrompt.js` (the rules for the model), `spotlightLog.js` (the pick log)
- `src/i18n/` — catalogs, `locales.json`, the ICU-subset formatter, the validator
- `src/lib/ignoreList.js`, `src/lib/rewardMuteList.js`, `src/lib/allowList.js` — each owns a
  Firestore format; never read those fields directly
- `scripts/` — backfills, EventSub maintenance, pronunciation probes (excluded from deploys)

## Channel config (`ttsChannelConfigs`)

`DEFAULT_TTS_SETTINGS` is the only source of defaults. Fields with non-obvious semantics:

| Field | Default | Note |
|---|---|---|
| `engineEnabled` | on | Suppresses speech, never commands |
| `mode` | `command` | `all`, `command`, `bits_points_only`, `highlighted_only` (reads only Twitch "Highlight My Message" chat. Cheers keep `readCheerMessages`), `spotlight` (a model picks the few chat messages worth reading) |
| `botRespondsInChat` | `true` | `false` = listen only, configure from the dashboard |
| `readCheerMessages`, `bitsMinimumAmount` | `true`, 1 | Cheers skip `ttsPermissionLevel`; forced on in `bits_points_only` |
| `readCommandMessages` | `true` | `all` mode only: read other bots' `!commands`. Never affects `!tts` or cheers |
| `altstreamTtsRewardId` | unset | AltStream channels only: the ID of the TTS reward. The streamer makes it on AltStream and picks it in the dashboard. The Twitch reward fields do not apply there |
| `readBotMessages` | unset | AltStream chat only: read the messages of other bots. Only `true` turns it on. The bot never reads its own messages |
| `spotlightGuidance` | unset | Free text for the router (the model that picks the messages), at most `SPOTLIGHT.GUIDANCE_MAX` (300) characters. A preference only. An empty string clears it |
| `maxMessageLength` | unset | The character limit of a viewer message, 20 to 500 (`MESSAGE_LENGTH` in `tts-config.json`). Read it with `messageLimitOf`. A value out of range reads as no limit |
| `spotlightCard` | `false` | Shows a card in the browser source while a pick plays. Dashboard only |
| `speakRedemptionEvents`, `mutedRewardIds` | — | Exclusion map keyed by reward ID; title is display only |
| `announceUnfulfilledRedemptions` | `true` | Read as `!== false`. In this mode every `.update` is suppressed |
| `ignoredUserIds` | — | Map of `"<platform>:<accountId>"` (`twitch`, `youtube`, or `altstream`) to a provenance record |
| `languageBoost` | `auto` | A language hint for the speech model, **not** a locale |
| `announcementLocale` | unset | Overrides the locale derived from `languageBoost` |
| `pronunciations` | — | Channel overrides; an empty value disables the built-in |
| `readFullUrls` | `false` | Off reads only the domain |
| `style` | unset | Free text that tells the voice how to speak. `emotion` is its retired predecessor: read only, never written |
| `voiceStyle`, `voiceLanguage` | unset | The manner and the language of a mapped MiniMax voice, written by the backfill. A change of voice clears both |
| `speed`, `pitch` | 1.0, 0 | Stored as numbers, sent as one of five steps in words. Approximate |
| `disabledSoundTags` | `[]` | Tags such as `moan` that are removed from text. Every other tag makes its sound |

Also: voice ID, per-voice volume, profanity filter (off by default), per-user
preferences. Details: `docs/channel-config.md`.

## Chat commands

`!tts` + `status`, `on|off`, `mode all|command|bits|highlight|spotlight`, `voices`, `voice <id>`, `emotion <e>` (old name: writes the style words of the emotion),
`style <text|off>`, `speed <number|word>`, `pitch <number|word>`, `lang <l>`,
`pause|resume`, `stop` (own message; mods any), `clear`, `ignore [add] <user>`, `ignore del [user]`,
`<text>` (speak it). Mod only: `defaultlanguage <l>`, `defaultstyle <text|off>`, `spotlight <text|off>`, `maxlength <number|off>`, `tags off|on <tag|all>`,
`pronounce <word> = <say>` and
`pronounce list|remove|off|test|defaults`, `redeems mute|unmute <title>` and `redeems list|all`,
`readcommands on|off`, `profanity block|allow|status`.

## Rules that are easy to break

**Chat handling** — `docs/chat-behavior.md`
- `engineEnabled`, the ignore list and banned words gate speech only. Commands always run; the
  one held back is `!tts <text>`, because it is speech.
- YouTube messages never reach `commandProcessor`. Only `!tts <text>` is recognised; subcommand
  names stay silent (`commands/tts/subcommandNames.js`, kept separate to avoid an import cycle).
  YouTube role checks use badges only, never the display name.
- A cheer starting with `!tts` goes to the cheer branch, not `say.js`.
- `decideChatSpeech` in `src/lib/chatMode.js` decides what the mode does with a chat message, for all
  three platforms. Change a mode rule there, not in a platform handler.
- A deleted message, a timeout or a ban removes the clips made from chat messages, also from the
  player's own queue (`dropClip`). Chat speech must carry `messageId` and `chatAtMs` to enqueue,
  or it cannot be removed. A removal covers messages up to 5 s after it, because a ban can arrive first.
  A removal matches only clips of its own platform. AltStream sends `delete` and `clear`. A `clear` that
  names no viewer removes all chat.

**Text rewriting** — `docs/pronunciation-and-profanity.md`
- The profanity filter runs in `ttsQueue.enqueue`, not `formatTtsText`: the viewer's language is
  only resolved there. English is always in the active rule set.
- Pin an acronym in the dictionary if its expansion is profane, even when the model expands it
  unaided; model-side expansion happens downstream of the filter.
- Rule caches key on locale as well as on the source object. Keep it that way.
- Rules run on the gaps between URLs. Do not reintroduce placeholder substitution.
- Scope a pronunciation entry by language (`except`) only where the local meaning differs.
- An announcement gets its text from a catalog template, not from `formatTtsText`. Wrap the
  translator of an announcement handler with `withSpokenNames`, or the channel's entries do not
  apply to viewer names. Only the channel's entries apply to a name, never the built-ins.
- Gemini spells most acronyms as letters, so the dictionary stays. The laugh acronyms (`lol`,
  `lmao`, `rofl`) are left out on purpose: the model turns them into a real laugh.
- A disabled sound tag is removed in `ttsQueue.enqueue`, before the profanity filter.
- If you change the English profanity list, run `node scripts/generate-profanity-splits.js`.
  It writes the split forms such as `bi tch`, and a test fails on a file that is out of date.
- The replace engine shares one pair of lookarounds across neighboring terms. Do not put a
  pair on each term, because the first message with an emoji then took 6 seconds.

**i18n** — `docs/i18n.md`
- Everything the bot says resolves at the channel locale, never per viewer. Commands use
  `context.t('cmd.…')`; a command without a translator throws by design.
- `en.json` is the contract. Catalogs are generated by `npm run translate` and committed;
  `src/i18n/validate.js` rejects anything malformed, including wrong plural categories.
- A message whose singular and plural differ in structure takes two keys (`x`, `x.repeated`).
- `format.js` is a dependency-free ICU subset; a literal `{` or `}` cannot appear in a message.
- Validators return `{ reasonKey, reasonParams }`, never prose. `usage` strings stay untranslated.
- Code that writes when a setting is absent must read through a function that lets Firestore
  errors propagate (`getStoredLanguageBoost`). `getTtsState` returns defaults on a failed read.

**Ignore list** — `docs/ignore-list.md`
- Keys are immutable account IDs; the label is display only. Build values with
  `buildIgnoreEntry` — all four fields on every write, because `merge: true` deep-merges.
- The key is `twitch:<id>`, `youtube:<id>`, or `altstream:<id>`, never `altstream:as:<id>`.
- `source` decides who may lift an entry. A legacy string or unknown `source` reads as `moderator`.
- The format is mirrored by hand in `chatvibes-web-ui` (`functions/src/services/ignoreEntries.ts`,
  `public/js/common/ignoreEntries.ts`). Change all three together. The same applies to
  `rewardMuteList.js` and `functions/src/services/mutedRewards.ts`.
- The global opt-out is `ttsUserPreferences.globalOptOut` (`src/lib/globalOptOut.js`). Handlers
  call `isViewerGloballyOptedOut` before they format the text of a viewer. `ttsQueue.enqueue` drops
  all speech from an opted-out viewer except an `event` and the TTS reward. An announcement keeps
  the words of the viewer only in `textWithViewerMessage`, never in `text`.

**Rewards** — `docs/channel-config.md`
- Title resolution is deterministic first; the model may only narrow within the candidates shown.
- Reward lookups need the broadcaster's token, so `customRewards.js` bypasses `helixClient.js`.
- The mute guard sits before the pending-approval stash in `handleRedemptionAnnouncement`.
- On AltStream, the reward is the one in `altstreamTtsRewardId` (`altstream/ttsReward.js`). The bot refunds a
  refused redemption. If `channelPoints.skipQueue` is not `false`, it fulfills a clean redemption before the
  message plays, and a failed fulfill does not stop the message. Otherwise the redemption waits for the streamer.
- The bot settles each TTS reward redemption (`redemptionStatus.js`). Refuse or approve it on the
  unfulfilled `.add`, because Twitch refunds only an `UNFULFILLED` redemption. A moderator mute
  refunds and is never read.
- The character limit (`src/lib/messageLength.js`) refuses a TTS reward only on the unfulfilled `.add`,
  where a refund is possible, and counts the typed text. Every other message over the limit is cut,
  never dropped, because bits cannot be refunded. The cut is the last step of `formatTtsText` and
  counts the formatted text. Do not move it to `ttsQueue.enqueue`: there the words of the viewer are
  inside a template. Pass `maxLength: messageLimitOf(ttsConfig)` at each new `formatTtsText` call.
- Get the broadcaster token only through `getBroadcasterAccessToken`, which refreshes it. The token
  fields are written by the bot and by the dashboard (`functions/src/services/twitch.ts`). Change both
  together. Never log a token. The logger removes the request from an HTTP error (`serializeError`
  in `src/lib/logger.js`), because the request has the token. Do not log `error.config` by hand.

**Keys** — `docs/channel-config.md`
- Every channel- or viewer-scoped record is keyed by the immutable account ID, never the login. A Twitch ID
  is bare. An AltStream ID is `as:<id>`. Build a viewer key with `viewerKey(platform, id)`:
  `ttsChannelConfigs/<broadcasterId>` (and its `userPreferences.<userId>`),
  `ttsUserPreferences/<userId>`, `ttsQueuePersistence/<broadcasterId>`. Logins are display labels.
- A login the allow-list cannot map to an ID resolves to nothing, not to itself: reads get
  defaults uncached, writes return false. No viewer ID, no viewer preferences.

**Platforms**: `docs/channel-config.md`
- The platforms are `twitch`, `altstream`, and `youtube`. YouTube is not a channel platform: its chat belongs
  to a Twitch channel. Helpers are in `src/lib/platform.js`. Twitch values stay bare. AltStream values use the
  prefix `as:`: channel document key `as:<id>`, channel name in memory `as:<login>`, viewer ID `as:<id>`. A
  `managedChannels` document carries `platform` and `platformUserId`, and `channelName` stays the bare login.
- Use `platformOf`, `withPlatform`, `stripPlatform`, `viewerKey`, and `channelSupports` (a capability map).
  Do not assume that an ID is numeric. `getActiveManagedChannels()` and `getActiveChannels()` return every
  platform, so a loop that calls Twitch must pass `{ platform: PLATFORM_TWITCH }`.
- Every AltStream API call goes through `src/components/altstream/altstreamClient.js`. The bot token of a
  channel is in `users/{as:<id>}/private/altstream`. Never log it. `chatSender.js` keeps one queue for each platform.
- The webhook route checks the signature. The event `id` is opaque, and each `id` is claimed once, in memory and
  then in Firestore. Unknown event types are ignored. An event for a channel that another instance owns goes
  through `channelInbox.js`.
- `altstream/subscriptionSync.js` subscribes the proxy to each active AltStream channel. Only the leader runs
  it, from the `managedChannels` listener, its first snapshot included.
- YouTube chat is off on an AltStream channel (`youTubeEnabledFor`).
- The settings are `ALTSTREAM_WEBHOOK_SECRET`, `ALTSTREAM_PROXY_URL`, `ALTSTREAM_PROXY_ADMIN_SECRET`, and
  `ALTSTREAM_API_BASE`. All are optional. Without the webhook secret, the route answers `503`.
- `node scripts/approve-altstream-channel.js <login>` approves a channel by writing `altstreamApprovals/{login}`.
  `--revoke` removes the approval, and `--list` lists them. The first sign-in deletes the approval. To remove a channel that signed in, delete its `managedChannels` document.

**Channels and EventSub** — `docs/allow-list.md`, `docs/eventsub-duplicate-subscriptions.md`,
`docs/CHANNEL_MANAGEMENT.md`
- `isChannelAllowed` (document exists) is not `isChannelActive` (`isActive: true`). Gate anything
  that speaks or reacts on *active*; gate what belongs to the owner (overlay socket, settings
  API) on *allowed*.
- Every instance keeps the allow-list current (`listenForAllowListChanges`); only the leader's
  `listenForChannelChanges` also touches EventSub subscriptions.
- **Set `PUBLIC_URL` in `.env` to the deployed value before running any subscribe script.** The
  service answers on two hostnames and Twitch treats the callbacks as distinct, so every message
  is spoken twice. Check with `scripts/verify-channel-subscriptions.js`.

**Several instances** — `docs/multi-instance.md`
- A channel is leased to the instance holding its browser source (`channelOwnership.js`), and
  webhooks landing elsewhere are forwarded to it through `channelInbox.js`. State fed by a
  channel's events (the queue, held redemptions, shared-chat sessions) is only whole on the
  owner; a new loop or cache of that kind must act only where `ownsBroadcaster()` is true.
- Anything that must survive a change of owner goes in the queue handoff or in Firestore, not
  in memory. Ownership is off outside Cloud Run (`CHANNEL_OWNERSHIP_ENABLED` overrides), and
  then every check is true.

**Audio** — `docs/audio-delivery.md`
- Synthesis is streamed and forwarded slice by slice, as raw PCM, to players that announced
  `pcmAudio`. Every other player gets the clip as one WAV frame.
  Every failure path must send `audioEnd { discard: true }`, or the player holds the clip open.
- There is one provider. On a failure the bot tries the main model a second time, then the
  fallback model one time. It does not try again after a refusal (`TtsBlockedError`) or after
  a slice reached a player.
- Only a spotlight clip uses the flex tier for synthesis, and only on its first attempt
  (`serviceTier` in `generateSpeech`). Do not send other clips on flex: a flex answer can
  take more than 10 seconds.
- Every request sends `store: false`. Do not remove it: the API keeps interactions by default.
- A setting reaches the model only through `styleBuilder.buildStyle`. Do not add words to the
  style in other places, because long style text makes the voice drift.

**Spotlight**: `docs/spotlight.md`
- Spotlight candidates are never formatted before a pick. `speak()` runs only for a pick, because an
  emote description is a model call.
- A message that starts with `!` is never a candidate, whatever `readCommandMessages` says.
- Every router request sends `store: false`. Chat text never goes in an info log line.
- The streamer guidance can add kinds of message to the picks and remove kinds. It must not unlock
  the fixed list in `spotlightPrompt.js`: sexual remarks, hate, personal data, spam and orders to
  the model. Keep the prompt short, and run `scripts/probe-spotlight-router.js` after each change to it.
- The buffer accepts and flushes only where `ownsBroadcaster()` is true, and it is dropped on
  ownership `lost`. A handover loses at most one window of candidates.
- `clipMeta` goes directly before the first frame of the clip, once for each socket. It is never held
  or replayed.
- The player sets card text only with `textContent` or text nodes. Chat is not trusted. An emote
  is an `<img>` whose `src` is HTTPS on a host in `EMOTE_HOSTS` (it includes `altstream.online`). The server (`cardParts.js`) and
  the player (`tts-player.js`) each keep that list and check it. Change both together.
- The format of `ttsSpotlightLog` is mirrored by hand in `chatvibes-web-ui`
  (`functions/src/services/spotlight.ts`). Change both together.
- In `@google/genai` calls, `systemInstruction` must sit inside `config`. The SDK drops a top-level one.

**Voices** — `docs/channel-config.md`
- Voice IDs come from `gemini-voices.json` (`scripts/sync-gemini-voices.js`). Do not type them
  by hand. Read a stored voice through `voiceResolver.resolveVoice`: it can still be a MiniMax ID.
- The catalog and `tts-config.json` are copied to the web UI by `npm run sync-constants`. The
  style tables are mirrored there (`functions/src/services/style.ts`). Change both together.
- A clip no socket takes is held 30s and replayed on the next hello; a stop drops it. A
  client gets `HELLO_GRACE_MS` to say hello before it counts as an outdated player.
- `TTS_TIMING` is the per-clip latency log: `jsonPayload.logKey="TTS_TIMING"`.

## Operations

Cloud Run (service `chatvibes-tts-service`, project `chatvibestts`, `us-central1`) runs at `LOG_LEVEL=info`, and most silent branches log
at `debug` — an absent log line is not evidence that nothing happened.
