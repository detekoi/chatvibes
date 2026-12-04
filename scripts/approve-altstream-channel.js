#!/usr/bin/env node

/**
 * scripts/approve-altstream-channel.js
 *
 * Approves an AltStream channel for the TTS bot, before the streamer signs in.
 * It writes altstreamApprovals/{login} = { approvedAt }. The dashboard reads it
 * at the first sign-in (see scripts/lib/altstreamApprovals.js).
 *
 * Usage:
 *   node scripts/approve-altstream-channel.js <login>            approve a channel
 *   node scripts/approve-altstream-channel.js <login> --revoke   remove the approval
 *   node scripts/approve-altstream-channel.js --list             list the approvals
 *
 * Options:
 *   --project <id>   Firestore project (default: chatvibestts)
 */

import { Firestore } from '@google-cloud/firestore';
import {
    normalizeApprovalLogin,
    approveAltStreamChannel,
    revokeAltStreamChannel,
    listAltStreamApprovals,
} from './lib/altstreamApprovals.js';

const DEFAULT_PROJECT = 'chatvibestts';

function parseArgs(argv) {
    const options = { revoke: false, list: false, project: DEFAULT_PROJECT, login: null };
    for (let i = 0; i < argv.length; i++) {
        const arg = argv[i];
        if (arg === '--revoke') options.revoke = true;
        else if (arg === '--list') options.list = true;
        else if (arg === '--project') options.project = argv[++i];
        else if (arg === '--help' || arg === '-h') options.help = true;
        else if (!arg.startsWith('--') && !options.login) options.login = arg;
        else throw new Error(`Unknown argument: ${arg}`);
    }
    return options;
}

function usage() {
    console.log('Usage: node scripts/approve-altstream-channel.js <login> [--revoke] [--project <id>]');
    console.log('       node scripts/approve-altstream-channel.js --list [--project <id>]');
}

async function main() {
    let options;
    try {
        options = parseArgs(process.argv.slice(2));
    } catch (err) {
        console.error(err.message);
        usage();
        process.exit(1);
    }
    if (options.help || (!options.list && !options.login) || !options.project) {
        usage();
        process.exit(options.help ? 0 : 1);
    }

    const db = new Firestore({ projectId: options.project });

    if (options.list) {
        const rows = await listAltStreamApprovals(db);
        if (rows.length === 0) {
            console.log(`No AltStream channels are approved in ${options.project}.`);
            return;
        }
        for (const row of rows) {
            console.log(`${row.login}\t${row.approvedAt ? row.approvedAt.toISOString() : '-'}`);
        }
        return;
    }

    const login = normalizeApprovalLogin(options.login);
    if (!login) {
        console.error(`"${options.login}" is not a valid AltStream login (lowercase letters, digits and _, at most 40).`);
        process.exit(1);
    }

    if (options.revoke) {
        const { existed } = await revokeAltStreamChannel(db, login);
        console.log(existed
            ? `Removed the approval of ${login} in ${options.project}. If the channel signed in already, switch it off in managedChannels too.`
            : `${login} was not approved in ${options.project}.`);
        return;
    }

    const { created } = await approveAltStreamChannel(db, login);
    console.log(created
        ? `Approved ${login} in ${options.project}. The streamer can now sign in to the dashboard with an AltStream bot token.`
        : `${login} is already approved in ${options.project}.`);
}

main().catch(err => {
    console.error('Failed:', err.message);
    process.exit(1);
});
