import fs from 'fs';
import path from 'path';

interface SubscriptionLicense {
    app: string;
    positions?: string[];
}

interface SubscriptionFile {
    email: string;
    username: string;
    domain: string;
    subscriptionId: string;
    createdAt?: string;
    expiresAt?: string;
    licenses?: SubscriptionLicense[];
    // THIS PERSON IS OUT, whatever the domain says. Needed because a personal file with an empty
    // subscriptionId is a STUB -- written automatically the first time anybody's subscription is
    // read -- and a stub has to fall back to the domain, or a domain-wide grant would reach only
    // the people who had never signed in. So "no subscription" and "excluded from the domain's"
    // cannot be the same state, and removing one person's subscription sets this.
    excluded?: boolean;
}

export type CoreStatus = 'inactive' | 'active' | 'ptx_active';

export type LicenseStatus =
    | 'granted'
    | 'denied_no_license_for_app'
    | 'denied_position_not_allowed'
    | 'denied_subscription_expired'
    | 'no_subscription';

export interface LicenseCheckResult {
    email: string;
    coreStatus: CoreStatus;
    licenseStatus: LicenseStatus;
    subscriptionId?: string;
    app?: string;
    position?: string;
    reason?: string;
    licenses?: SubscriptionLicense[];
}

function splitEmail(email: string): { username: string; domain: string } {
    const parts = String(email).split('@');
    if (parts.length !== 2) {
        throw new Error(`Invalid email: ${email}`);
    }
    return { username: parts[0], domain: parts[1] };
}

function sanitizeForDir(name: string): string {
    // Only keep letters, digits, dot, dash, underscore
    return String(name).replace(/[^a-zA-Z0-9._-]/g, '_');
}

/**
 * Helper: create a default/local subscription file for a user.
 * This is a stub that represents "no subscription yet" but
 * ensures a file exists on disk.
 */
function createDefaultSubscriptionForUser(
    email: string,
    configPath: string
): { filePath: string; data: SubscriptionFile } {
    const { username, domain } = splitEmail(email);
    const sanitizedDomain = sanitizeForDir(domain);

    const subscriptionsRoot = path.join(configPath, 'subscriptions');
    const domainDir = path.join(subscriptionsRoot, sanitizedDomain);

    if (!fs.existsSync(domainDir)) {
        fs.mkdirSync(domainDir, { recursive: true });
    }

    const filePath = path.join(domainDir, `${username}.json`);

    const nowIso = new Date().toISOString();

    const data: SubscriptionFile = {
        email,
        username,
        domain,
        // Empty subscriptionId means: stub/default, no real subscription.
        subscriptionId: '',
        createdAt: nowIso,
        // No expiresAt, no licenses by default.
        licenses: []
    };

    fs.writeFileSync(filePath, JSON.stringify(data, null, 2), 'utf-8');

    return { filePath, data };
}

/**
 * NEW SCHEME:
 *   subscriptions/<sanitizedDomain>/<username>.json
 * Example:
 *   email = "alice@example.com"
 *   => subscriptions/example.com/alice.json
 *
 * If the subscription file does not exist, we create a default stub.
 */
export function loadSubscriptionForUser(
    email: string,
    configPath: string,
    // WRITING A STUB IS A SIDE EFFECT OF READING, and not every reader can afford it. The
    // entitlement check behind /free-quota runs on every page load, including for somebody who
    // has never signed in, and a read that writes a file would put one in config/subscriptions
    // for each of them. Passing false answers from what is on disk and writes nothing.
    //
    // One resolver either way, because two would drift: the whole point of the fallback is the
    // order -- personal file, then the domain's, then nothing -- and a second copy of that order
    // is a second answer to the same question.
    create: boolean = true
): { filePath: string; data: SubscriptionFile } | null {
    const { username, domain } = splitEmail(email);
    const sanitizedDomain = sanitizeForDir(domain);

    const subscriptionsRoot = path.join(configPath, 'subscriptions');
    const domainDir = path.join(subscriptionsRoot, sanitizedDomain);

    // A WHOLE DOMAIN AT ONCE: subscriptions/<domain>/_domain.json
    //
    // The lookup was strictly <domain>/<username>.json, so "everybody at violetresearch.org has a
    // subscription" meant one file per person -- and a person who signed in for the first time
    // tomorrow had none, however many had been written yesterday. There was no way to say it
    // about a domain, only about a list of people who happened to be in it.
    //
    // A personal file still wins: this is a FALLBACK, consulted when there is no personal file
    // or when the one there is a stub with no subscriptionId. So an individual arrangement, or a
    // revocation written as an empty licenses list with a real subscriptionId, still overrides
    // the domain. The username is substituted in, so the result still names the person.
    //
    // _domain is not a legal local part before the @ in practice and sanitizeForDir keeps it
    // intact, so it cannot collide with somebody's username.
    const domainFile = path.join(domainDir, '_domain.json');
    const filePath = path.join(domainDir, `${username}.json`);

    const domainWide = (excluded?: boolean): { filePath: string; data: SubscriptionFile } | null => {
        if (excluded) return null;
        try {
            if (!fs.existsSync(domainFile)) return null;
            const raw = fs.readFileSync(domainFile, 'utf-8');
            const d = JSON.parse(raw) as SubscriptionFile;
            if (!d || !d.subscriptionId) return null;
            return {
                filePath: domainFile,
                data: { ...d, email, username, domain }
            };
        } catch (err) {
            console.error('Error reading domain subscription', domainFile, err);
            return null;
        }
    };

    if (!fs.existsSync(filePath)) {
        // The domain's own subscription, before falling back to a stub that says nobody has one.
        const dw = domainWide();
        if (dw) return dw;
        // Auto-create a default subscription file for this user.
        if (!create) return null;
        return createDefaultSubscriptionForUser(email, configPath);
    }

    const raw = fs.readFileSync(filePath, 'utf-8');
    const data: SubscriptionFile = JSON.parse(raw);
    // A personal file that is only a stub -- written by the line above on some earlier read, and
    // carrying no subscriptionId -- is not an answer. It was the whole reason a domain-wide grant
    // appeared to do nothing for anybody who had ever signed in before it was written.
    if (!data || !data.subscriptionId) {
        const dw = domainWide(!!(data && data.excluded));
        if (dw) return dw;
    }
    return { filePath, data };
}

/**
 * IS THERE A SUBSCRIPTION ON FILE FOR THIS ADDRESS, whatever app is asking.
 *
 * determineLicenseStatus answers "may this person use THIS app", which needs an app name and a
 * licence row. The free-tier badge asks something simpler and app-agnostic -- is this account
 * subscribed at all -- and had no way to ask it, so it asked Stripe instead and a domain-wide
 * grant written by the administration screen lifted nothing.
 *
 * Reads only. No stub is written, because this runs on every page load.
 *
 * Reports `granted` rather than `paid`: an operator writing a file is a favour, not a sale, and
 * a revenue report that cannot tell them apart is a report that overstates revenue. The same
 * discipline the comped-address list already follows.
 */
export function fileEntitlement(
    email: string,
    configPath: string
): { active: boolean; status: 'granted' | 'inactive'; via: string; detail: string } {
    const no = { active: false, status: 'inactive' as const, via: 'file', detail: 'none' };
    const key = ('' + (email || '')).trim().toLowerCase();
    if (!key || key.indexOf('@') < 0) return { ...no, detail: 'no-email' };
    let found: { filePath: string; data: SubscriptionFile } | null = null;
    try {
        found = loadSubscriptionForUser(key, configPath, false);
    } catch (err) {
        console.error('[license] could not read a subscription for', key, err);
        return { ...no, detail: 'unreadable' };
    }
    if (!found || !found.data) return no;
    const data = found.data;
    // EXCLUDED IS A REFUSAL, NOT AN ABSENCE. Removing one person from a domain-wide grant writes
    // a stub with excluded:true, and the resolver already declines to fall back to the domain for
    // them -- but a stub still has no subscriptionId, so this would read as "no subscription"
    // either way. Named here so the reason is in the log rather than inferred.
    if (data.excluded) return { active: false, status: 'inactive', via: 'file', detail: 'excluded' };
    const core = determineCoreStatus(data.subscriptionId);
    if (core === 'inactive') return no;
    // An expiry in the past is not a subscription. determineLicenseStatus checks this too; it is
    // checked here as well because this is a separate question with the same answer, and a reader
    // of one should not have to know the other exists.
    const exp = data.expiresAt ? Date.parse('' + data.expiresAt) : NaN;
    if (isFinite(exp) && exp < Date.now()) {
        return { active: false, status: 'inactive', via: 'file', detail: 'expired ' + data.expiresAt };
    }
    const whole = /(^|[\\/])_domain\.json$/.test(found.filePath);
    return {
        active: true, status: 'granted', via: 'file',
        detail: (whole ? 'domain ' : 'personal ') + (data.subscriptionId || '')
    };
}

export function determineCoreStatus(subscriptionId?: string): CoreStatus {
    if (!subscriptionId) return 'inactive';
    if (subscriptionId.startsWith('d')) return 'ptx_active';
    return 'active';
}

export function determineLicenseStatus(
    email: string,
    app: string | undefined,
    position: string | undefined,
    configPath: string
): LicenseCheckResult {
    const sub = loadSubscriptionForUser(email, configPath);

    // Defensive check; in practice loadSubscriptionForUser now always returns a value.
    if (!sub) {
        return {
            email,
            coreStatus: 'inactive',
            licenseStatus: 'no_subscription',
            reason: 'No subscription file found for this user.'
        };
    }

    const { data } = sub;
    const subscriptionId = data.subscriptionId;
    const coreStatus = determineCoreStatus(subscriptionId);
    const now = new Date();

    // If this is the auto-created default subscription (no real subscriptionId),
    // treat it as "no_subscription" while still having a file on disk.
    if (!subscriptionId) {
        return {
            email,
            app,
            position,
            coreStatus,
            licenseStatus: 'no_subscription',
            reason: 'Default subscription stub created; no active subscription exists.',
            licenses: data.licenses ?? []
        };
    }

    // Expiration check
    if (data.expiresAt) {
        const exp = new Date(data.expiresAt);
        if (exp.getTime() < now.getTime()) {
            return {
                email,
                app,
                position,
                subscriptionId,
                coreStatus,
                licenseStatus: 'denied_subscription_expired',
                reason: 'Subscription is expired.',
                licenses: data.licenses ?? []
            };
        }
    }

    // If no specific app requested, just return core status
    if (!app) {
        return {
            email,
            app,
            coreStatus,
            subscriptionId,
            licenseStatus: 'granted',
            reason: 'Subscription is valid; no specific app/position requested.',
            licenses: data.licenses ?? []
        };
    }

    const licenses = data.licenses ?? [];

    // CASE-INSENSITIVE APP MATCH, AND "all" MEANS ALL.
    //
    // The match was strictly equal, so a licence written as {"app": "all"} matched an app named
    // "all" and nothing else. Somebody granting a whole domain a subscription "for all" -- which
    // is what the administration screen's Apps field invites, since it asks for a list and gives
    // no other way to say every app -- got a subscription that licensed nothing, and the only
    // sign of it was denied_no_license_for_app in a log.
    //
    // "*" too, because that is the other thing somebody types, and an empty string is NOT a
    // wildcard: a licence row with no app in it is a row somebody half-filled in, and reading
    // that as "everything" would turn a mistake into a grant.
    const appLower = app.toLowerCase();
    const WILDCARDS = ['all', '*'];
    const appLicense = licenses.find(
        (l) => (l.app || '').toLowerCase() === appLower
    ) || licenses.find(
        (l) => WILDCARDS.indexOf(('' + (l.app || '')).trim().toLowerCase()) >= 0
    );

    if (!appLicense) {
        return {
            email,
            app,
            position,
            subscriptionId,
            coreStatus,
            licenseStatus: 'denied_no_license_for_app',
            reason: `User does not have a license for app "${app}".`,
            licenses
        };
    }

    // No position restriction
    if (!position || !appLicense.positions || appLicense.positions.length === 0) {
        return {
            email,
            app,
            position,
            subscriptionId,
            coreStatus,
            licenseStatus: 'granted',
            reason: (WILDCARDS.indexOf(('' + (appLicense.app || '')).trim().toLowerCase()) >= 0
                ? 'User has a license for every app (no position restriction).'
                : 'User has a license for this app (no position restriction).'),
            licenses
        };
    }

    const positionLower = position.toLowerCase();
    const allowed = appLicense.positions.some(
        (p) => p.toLowerCase() === positionLower
    );

    if (!allowed) {
        return {
            email,
            app,
            position,
            subscriptionId,
            coreStatus,
            licenseStatus: 'denied_position_not_allowed',
            reason: `User has a license for app "${app}" but not for position "${position}".`,
            licenses
        };
    }

    return {
        email,
        app,
        position,
        subscriptionId,
        coreStatus,
        licenseStatus: 'granted',
        reason: 'User is licensed for this app and position.',
        licenses
    };
}
