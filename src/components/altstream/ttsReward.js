// src/components/altstream/ttsReward.js
// Where a channel config names its AltStream TTS reward.
//
// The streamer makes the reward on AltStream (the API cannot create one) and
// picks it in the dashboard, which stores its id under this field name, both on
// the config document and in `channelPoints` (chatvibes-web-ui
// functions/src/api/rewards.ts, saveAltstreamTtsReward). The Twitch fields
// (`channelPoints.rewardId`, `channelPointRewardId`) are not used on AltStream.

export const ALTSTREAM_TTS_REWARD_FIELD = 'altstreamTtsRewardId';

/**
 * The id of the channel's AltStream TTS reward, as a string, or null.
 * @param {object} ttsConfig
 * @returns {string|null}
 */
export function altStreamTtsRewardId(ttsConfig) {
    const value = ttsConfig?.[ALTSTREAM_TTS_REWARD_FIELD] ?? ttsConfig?.channelPoints?.[ALTSTREAM_TTS_REWARD_FIELD];
    if (value === undefined || value === null || value === '') return null;
    return String(value);
}
