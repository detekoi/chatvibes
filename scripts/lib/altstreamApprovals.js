// scripts/lib/altstreamApprovals.js
// The AltStream allow-list before a channel signs in.
//
// An administrator approves an AltStream channel by its login, because its
// AltStream id is not known until the streamer signs in to the dashboard. The
// dashboard reads altstreamApprovals/{login} at the first sign-in and creates
// managedChannels/as:<id>; after that the managed document is the allow-list
// entry and the first sign-in deletes the approval (chatvibes-web-ui
// functions/src/auth/altstreamLogin.ts). To remove a channel that signed in,
// delete its managedChannels document. --list shows only the approvals that are
// not used yet.

import { isValidAltStreamLogin } from '../../src/lib/platform.js';

export const APPROVALS_COLLECTION = 'altstreamApprovals';

/**
 * The login as stored: lowercase, no "@" and no "as:" prefix.
 * @param {string} value
 * @returns {string|null} null when it is not a valid AltStream login.
 */
export function normalizeApprovalLogin(value) {
    const login = String(value || '').trim().replace(/^@/, '').replace(/^as:/i, '').toLowerCase();
    return isValidAltStreamLogin(login) ? login : null;
}

/**
 * Approve a channel. Approving it again keeps the first approval time.
 * @returns {Promise<{login: string, created: boolean}>}
 */
export async function approveAltStreamChannel(db, login, { now = new Date() } = {}) {
    const ref = db.collection(APPROVALS_COLLECTION).doc(login);
    const snap = await ref.get();
    if (snap.exists) return { login, created: false };
    await ref.set({ approvedAt: now });
    return { login, created: true };
}

/**
 * Remove an approval. A channel that already signed in stays on the allow-list
 * through its managedChannels document: switch it off or delete that too.
 * @returns {Promise<{login: string, existed: boolean}>}
 */
export async function revokeAltStreamChannel(db, login) {
    const ref = db.collection(APPROVALS_COLLECTION).doc(login);
    const snap = await ref.get();
    if (snap.exists) await ref.delete();
    return { login, existed: snap.exists };
}

/**
 * Every approval, sorted by login.
 * @returns {Promise<Array<{login: string, approvedAt: Date|null}>>}
 */
export async function listAltStreamApprovals(db) {
    const snapshot = await db.collection(APPROVALS_COLLECTION).get();
    const rows = [];
    snapshot.forEach(doc => {
        const value = doc.data()?.approvedAt;
        const approvedAt = value && typeof value.toDate === 'function' ? value.toDate()
            : value instanceof Date ? value : null;
        rows.push({ login: doc.id, approvedAt });
    });
    return rows.sort((a, b) => a.login.localeCompare(b.login));
}
