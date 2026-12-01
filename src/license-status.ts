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
    configPath: string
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

    // 👇 CASE-INSENSITIVE APP MATCH
    const appLower = app.toLowerCase();
    const appLicense = licenses.find(
        (l) => (l.app || '').toLowerCase() === appLower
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
            reason: 'User has a license for this app (no position restriction).',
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
