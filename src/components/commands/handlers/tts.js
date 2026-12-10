// src/components/commands/handlers/tts.js
import logger from '../../../lib/logger.js';
import { enqueueMessage } from '../../../lib/chatSender.js';
// Import individual TTS command handlers
import status from '../tts/status.js';
import defaultVoice from '../tts/defaultVoice.js';
import defaultPitch from '../tts/defaultPitch.js';
import defaultSpeed from '../tts/defaultSpeed.js';
import defaultEmotion from '../tts/defaultEmotion.js';
import defaultLanguage from '../tts/defaultLanguage.js';
import language from '../tts/language.js';
import languageslist from '../tts/languagesList.js';
import voices from '../tts/voices.js';
import voice from '../tts/voice.js';
import pitch from '../tts/pitch.js';
import speed from '../tts/speed.js';
import pauseResume from '../tts/pauseResume.js';
import clear from '../tts/clear.js';
import stop from '../tts/stop.js';
import modeCmd from '../tts/mode.js';
import listCommands from '../tts/listCommands.js';
import toggleEngine from '../tts/toggleEngine.js';
import ignoreUser from '../tts/ignoreUser.js';
import listIgnored from '../tts/listIgnored.js';
import toggleEvents from '../tts/toggleEvents.js';
import emotionCmd from '../tts/emotion.js';
import say from '../tts/say.js';
import bitsconfig from '../tts/bits.js';
import permission from '../tts/permission.js';
import preferences from '../tts/preferences.js';
import emoteCmd from '../tts/emote.js';
import pronounce from '../tts/pronounce.js';
import profanity from '../tts/profanity.js';
import redeems from '../tts/redeems.js';
import readCommands from '../tts/readCommands.js';
import style from '../tts/style.js';
import defaultStyle from '../tts/defaultStyle.js';
import tags from '../tts/tags.js';
import spotlight from '../tts/spotlight.js';
import maxLength from '../tts/maxLength.js';
import { hasPermission } from '../commandProcessor.js'; // Import the centralized function
// Create subcommands object. Exported so tests can check it against
// tts/subcommandNames.js, which the YouTube path consults (see that file).
export const ttsSubCommands = {
    status,
    voices,
    defaultvoice: defaultVoice,
    defaultpitch: defaultPitch,
    defaultspeed: defaultSpeed,
    defaultemotion: defaultEmotion,
    defaultlanguage: defaultLanguage,
    language,
    lang: language,
    languageslist,
    voice,
    pitch,
    speed,
    emotion: emotionCmd,
    style,
    defaultstyle: defaultStyle,
    tags,
    pause: pauseResume,
    resume: pauseResume,
    clear,
    stop,
    mode: modeCmd,
    commands: listCommands,
    help: listCommands,
    off: toggleEngine,
    disable: toggleEngine,
    on: toggleEngine,
    enable: toggleEngine,
    ignore: ignoreUser,
    ignored: listIgnored,
    events: toggleEvents,
    bitsconfig,
    bits: bitsconfig,
    permission,
    preferences,
    prefs: preferences,
    settings: preferences,
    emote: emoteCmd,
    pronounce,
    pronunciation: pronounce,
    pronounciation: pronounce, // common misspelling
    profanity,
    profanityfilter: profanity,
    redeems,
    redeem: redeems,
    rewards: redeems,
    reward: redeems,
    readcommands: readCommands,
    chatcommands: readCommands,
    spotlight,
    maxlength: maxLength,
};

export default {
    name: 'tts',
    description: 'Controls the Text-to-Speech functionality. Use !tts commands for a link to all subcommands.',
    usage: '!tts <subcommand> [options]',
    permission: 'everyone', // Base command is for everyone, subcommands have their own permissions
    execute: async (context) => {
        const { channel, user, args, replyToId } = context;
        const channelNameNoHash = channel.substring(1).toLowerCase(); // Ensure lowercase

        if (args.length === 0) {
            // Direct call to listCommands handler if no args
            const helpHandler = ttsSubCommands['commands'];
            if (helpHandler && typeof helpHandler.execute === 'function') {
                // Pass context with command: 'commands' and args: []
                const helpContext = { ...context, command: 'commands', args: [] };
                await helpHandler.execute(helpContext);
            } else {
                enqueueMessage(channel, `For command info, see: https://docs.wildcat.chat/tts-commands.html#commands`, { replyToId });
            }
            return;
        }

        const subCommandNameFromArgs = args[0].toLowerCase(); // e.g., "on", "off", "status"
        let actualSubCommandHandler = ttsSubCommands[subCommandNameFromArgs];
        let effectiveSubCommandName = subCommandNameFromArgs;

        // If the subcommand is not found, treat it as an implicit 'say' command
        if (!actualSubCommandHandler || typeof actualSubCommandHandler.execute !== 'function') {
            // Not a recognized subcommand — treat the entire args as a TTS message
            const sayContext = {
                ...context,
                command: 'say',
                args: args, // Pass ALL original args as the message to say
            };
            await say.execute(sayContext);
            return;
        }

        // Permission check for the specific subcommand using the imported hasPermission
        // The 'user' object is context.user (tmi.js tags)
        // channelNameNoHash is already without '#' and now ensured lowercase
        // actualSubCommandHandler.permission is the required permission string
        const requiredSubCommandPermission = actualSubCommandHandler.permission || 'moderator'; // Default to moderator if not specified
        if (!hasPermission(requiredSubCommandPermission, user, channelNameNoHash)) {
            enqueueMessage(channel, context.t('cmd.noPermission', { subcommand: effectiveSubCommandName }), { replyToId });
            logger.warn(`Permission denied for user ${user.username} on command !tts ${effectiveSubCommandName} in ${channel}. Required: ${requiredSubCommandPermission}`);
            return;
        }

        // Create a new context for the subcommand, passing the *original* subcommand name
        // so that handlers like toggleEngine can know if it was 'on' or 'off'
        const subCommandContext = {
            ...context,
            command: effectiveSubCommandName, // This is what toggleEngine.js will see as context.command
            args: args.slice(1), // Pass remaining args to the subcommand handler
        };

        logger.info(`Executing TTS subcommand '!tts ${effectiveSubCommandName}' for user ${user.username} in ${channel}`);
        await actualSubCommandHandler.execute(subCommandContext);
    },
};