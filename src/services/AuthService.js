const jwt = require('jsonwebtoken');
const bcrypt = require('bcryptjs');
const { OAuth2Client } = require('google-auth-library');
const { Op } = require('sequelize');
const crypto = require('crypto');
const { User, Entity, Role, RefreshToken } = require('../models');

const hashToken = (token) => crypto.createHash('sha256').update(String(token)).digest('hex');
// When a refresh token expires, from the token itself (falls back to a year)
const expiryOf = (token) => {
    const decoded = jwt.decode(token);
    return decoded?.exp ? new Date(decoded.exp * 1000) : new Date(Date.now() + 365 * 24 * 3600 * 1000);
};
require('dotenv').config();

const client = new OAuth2Client(process.env.GOOGLE_CLIENT_ID);

// User ID: 4-20 letters and digits, at least one of each (stored lowercase)
// 4-20 letters and/or numbers: "ravi", "1024" and "ravi01" are all fine
const LOGIN_ID_RE = /^[a-z0-9]{4,20}$/;

// An error that belongs to one form field (the app shows it under that field)
class FieldError extends Error {
    constructor(message, field, status = 400) {
        super(message);
        this.field = field;
        this.status = status;
    }
}

const ACCOUNT_INCLUDE = [
    { model: Entity, attributes: ['id', 'name', 'code', 'active', 'is_deleted'] },
    { model: Role, attributes: ['name'] }
];

/**
 * Multi-company accounts
 * ----------------------
 * A person who works in several companies has one User row per company
 * (each with its own role and reporting line), linked by email.
 *
 * Rows count as the same person ("linked") when the person has proven it:
 * - they share the same password hash, or
 * - the session was started by proving the email itself (Google sign-in).
 * This stops an admin of one company from using a password they set on
 * their own row to reach the person's accounts in other companies.
 */
class AuthService {
    normalizeEmail(email) {
        return typeof email === 'string' ? email.trim().toLowerCase() : email;
    }

    normalizeLoginId(loginId) {
        return typeof loginId === 'string' ? loginId.trim().toLowerCase() : '';
    }

    /** Error message for a badly formed User ID, or null when it is fine */
    loginIdFormatError(loginId) {
        if (!loginId) return 'User ID is required';
        if (loginId.length < 4) return 'User ID must be at least 4 characters';
        if (loginId.length > 20) return 'User ID cannot exceed 20 characters';
        if (!/^[a-z0-9]+$/.test(loginId)) return 'User ID can contain only letters and numbers (no spaces or symbols)';
        return null;
    }

    /** The User ID a person (email) already has in any company, or null */
    async loginIdOfEmail(email) {
        const row = await User.findOne({
            where: { email: this.normalizeEmail(email), login_id: { [Op.ne]: null } },
            attributes: ['login_id']
        });
        return row ? row.login_id : null;
    }

    /** The person (email, name) using a User ID, or null. Deleted rows count: they can be restored. */
    async loginIdOwner(loginId) {
        const row = await User.findOne({
            where: { login_id: this.normalizeLoginId(loginId) },
            attributes: ['email', 'name', 'login_id']
        });
        return row ? { email: row.email, name: row.name, login_id: row.login_id } : null;
    }

    /**
     * The User ID to store for a person being added to a company (or edited).
     * - The person already has an ID somewhere: always that one (a different ID is refused)
     * - A brand-new person: the ID is required
     * - An existing person without an ID (email-only login so far): optional
     * Throws a FieldError for the 'login_id' field.
     */
    async resolveLoginId(email, requestedLoginId, { isNewPerson }) {
        const existing = await this.loginIdOfEmail(email);
        const requested = this.normalizeLoginId(requestedLoginId);

        if (existing) {
            if (requested && requested !== existing) {
                throw new FieldError(`This person already signs in with User ID "${existing}". One person has one User ID in every company.`, 'login_id');
            }
            return existing;
        }
        if (!requested) {
            if (isNewPerson) throw new FieldError('User ID is required', 'login_id');
            return null;
        }
        const formatError = this.loginIdFormatError(requested);
        if (formatError) throw new FieldError(formatError, 'login_id');

        const owner = await this.loginIdOwner(requested);
        if (owner && owner.email !== this.normalizeEmail(email)) {
            throw new FieldError(`User ID "${requested}" is already taken. Please choose another.`, 'login_id', 409);
        }
        return requested;
    }

    /** Gives every company row of a person the same User ID */
    async applyLoginIdToPerson(email, loginId, transaction) {
        if (!loginId) return;
        await User.update(
            { login_id: loginId },
            { where: { email: this.normalizeEmail(email) }, transaction }
        );
    }

    /** All usable accounts for a User ID (same filters as email) */
    async findAccountsByLoginId(loginId) {
        const users = await User.findAll({
            where: { login_id: this.normalizeLoginId(loginId), active: true, is_deleted: false },
            include: ACCOUNT_INCLUDE,
            order: [['created_at', 'ASC']]
        });
        return users.filter(u => !u.entity_id || (u.Entity && u.Entity.active && !u.Entity.is_deleted));
    }

    /** "Email or User ID" typed at sign-in / forgot password: the email it stands for, or null */
    async emailForIdentifier(identifier) {
        const value = typeof identifier === 'string' ? identifier.trim() : '';
        if (!value) return null;
        if (value.includes('@')) return this.normalizeEmail(value);
        const owner = await this.loginIdOwner(value);
        return owner ? owner.email : null;
    }

    /**
     * @param {object} user  User row (with Role included)
     * @param {string} amr   How the session was authenticated: 'password' or 'google'
     */
    generateTokens(user, amr = 'password') {
        const accessToken = jwt.sign(
            { id: user.id, email: user.email, role: user.Role?.name || 'L1', entity_id: user.entity_id, amr },
            process.env.JWT_SECRET,
            { expiresIn: process.env.JWT_EXPIRES_IN }
        );

        // A random id makes every refresh token unique, even two sign-ins in the same second
        const refreshToken = jwt.sign(
            { id: user.id, amr },
            process.env.JWT_REFRESH_SECRET,
            { expiresIn: process.env.JWT_REFRESH_EXPIRES_IN, jwtid: crypto.randomUUID() }
        );

        return { accessToken, refreshToken };
    }

    async verifyEntity(code) {
        const entity = await Entity.findOne({ where: { code, active: true, is_deleted: false } });
        if (!entity) throw new Error('Invalid entity code');
        return entity;
    }

    async verifyPassword(user, password) {
        if (!user.password) throw new Error('Password not set for this account');
        const isValid = await bcrypt.compare(password, user.password);
        if (!isValid) throw new Error('Invalid email or password');
        return true;
    }

    /** All usable accounts for an email: active user, and an active company (or a system account) */
    async findAccountsByEmail(email) {
        const users = await User.findAll({
            where: { email: this.normalizeEmail(email), active: true, is_deleted: false },
            include: ACCOUNT_INCLUDE,
            order: [['created_at', 'ASC']]
        });
        return users.filter(u => !u.entity_id || (u.Entity && u.Entity.active && !u.Entity.is_deleted));
    }

    /** Accounts whose password matches (password login). identifier = email or User ID */
    async findAccountsByPassword(identifier, password) {
        const value = typeof identifier === 'string' ? identifier.trim() : '';
        const accounts = value.includes('@')
            ? await this.findAccountsByEmail(value)
            : await this.findAccountsByLoginId(value);
        const matches = [];
        for (const account of accounts) {
            if (account.password && await bcrypt.compare(password, account.password)) {
                matches.push(account);
            }
        }
        return matches;
    }

    /** Accounts the signed-in person may switch between */
    async findLinkedAccounts(currentUserId, amr) {
        const current = await User.findByPk(currentUserId);
        if (!current || !current.active || current.is_deleted) throw new Error('Account not found');

        const accounts = await this.findAccountsByEmail(current.email);
        return accounts.filter(a =>
            a.id === current.id ||
            amr === 'google' ||
            (a.password && a.password === current.password)
        );
    }

    /**
     * Picks the account to sign in to.
     * @param entityId  undefined = not chosen yet; null = system account; otherwise a company id
     * @returns the account, or null when the person must choose a company first
     */
    pickAccount(accounts, entityId) {
        if (entityId !== undefined) {
            const account = accounts.find(a => (a.entity_id || null) === (entityId || null));
            if (!account) throw new Error('You do not have access to this company');
            return account;
        }
        return accounts.length === 1 ? accounts[0] : null;
    }

    toCompanyOption(user) {
        return {
            entity_id: user.entity_id || null,
            name: user.Entity?.name || 'System',
            code: user.Entity?.code || null,
            role: user.Role?.name || 'L1'
        };
    }

    toUserPayload(user) {
        return {
            id: user.id,
            name: user.name,
            email: user.email,
            login_id: user.login_id || null,
            role: user.Role?.name || 'L1',
            entity_id: user.entity_id,
            workspace: user.Entity?.name || (user.entity_id ? 'Workspace' : 'System')
        };
    }

    async findUserByEmailOnly(email) {
        const [user] = await this.findAccountsByEmail(email);
        if (!user) throw new Error('Invalid email or password');
        return user;
    }

    async findUserByEmail(email, entityId) {
        const user = await User.findOne({
            where: { email: this.normalizeEmail(email), entity_id: entityId, active: true, is_deleted: false },
            include: ACCOUNT_INCLUDE
        });
        if (!user) throw new Error('Account access denied for this entity');
        return user;
    }

    /**
     * Saves a device's refresh token. With previousToken (a refresh), that device's entry is
     * replaced; otherwise (a new sign-in) a new device entry is added. Each device has its
     * own entry, so other phones stay signed in.
     */
    async updateRefreshToken(userId, token, previousToken = null) {
        const now = new Date();
        const values = { token_hash: hashToken(token), expires_at: expiryOf(token), last_used_at: now };
        let replaced = 0;
        if (previousToken) {
            [replaced] = await RefreshToken.update(values, { where: { user_id: userId, token_hash: hashToken(previousToken) } });
        }
        if (!replaced) await RefreshToken.create({ user_id: userId, ...values });

        // Tidy up: expired sign-ins, and the oldest beyond the limit per account
        await RefreshToken.destroy({ where: { user_id: userId, expires_at: { [Op.lt]: now } } });
        const rows = await RefreshToken.findAll({
            where: { user_id: userId }, attributes: ['id'], order: [['last_used_at', 'DESC'], ['created_at', 'DESC']]
        });
        if (rows.length > RefreshToken.MAX_PER_USER) {
            await RefreshToken.destroy({ where: { id: rows.slice(RefreshToken.MAX_PER_USER).map(r => r.id) } });
        }
        // A session from before per-device storage has now moved to its own entry
        if (previousToken && !replaced) {
            await User.update({ refresh_token: null }, { where: { id: userId, refresh_token: previousToken } });
        }
    }

    /** Signs one device out (its refresh token stops working) */
    async revokeRefreshToken(token) {
        if (!token) return;
        await RefreshToken.destroy({ where: { token_hash: hashToken(token) } });
    }

    /** @returns {{ user, amr }} */
    async verifyRefreshToken(token) {
        try {
            const decoded = jwt.verify(token, process.env.JWT_REFRESH_SECRET);
            // Role must be included, otherwise the new access token falls back to 'L1'
            const user = await User.findByPk(decoded.id, { include: ACCOUNT_INCLUDE });
            if (!user || !user.active || user.is_deleted) throw new Error('Invalid refresh token');
            const known = await RefreshToken.count({ where: { user_id: user.id, token_hash: hashToken(token) } });
            // Sessions from before devices were stored separately use the old column
            if (!known && user.refresh_token !== token) throw new Error('Invalid refresh token');
            if (user.entity_id && (!user.Entity || !user.Entity.active || user.Entity.is_deleted)) {
                throw new Error('Company is no longer active');
            }
            return { user, amr: decoded.amr || 'password' };
        } catch (err) {
            throw new Error('Refresh token verification failed');
        }
    }

    async verifyGoogleToken(idToken) {
        try {
            const ticket = await client.verifyIdToken({
                idToken,
                audience: process.env.GOOGLE_CLIENT_ID,
            });
            return ticket.getPayload();
        } catch (error) {
            throw new Error('Google token verification failed');
        }
    }

    /** Google proves the email, so every account with that email is usable */
    async findGoogleAccounts(payload) {
        const { sub: google_id, email } = payload;

        const accounts = await this.findAccountsByEmail(email);
        if (accounts.length === 0) {
            const anyUser = await User.findOne({ where: { email: this.normalizeEmail(email) } });
            throw new Error(anyUser
                ? 'This account has been disabled'
                : 'This Google account is not registered. Please contact your admin.');
        }

        // Link Google ID if not already linked
        for (const account of accounts) {
            if (!account.google_id) await account.update({ google_id });
        }
        return accounts;
    }

    async updatePassword(userId, newPassword) {
        const hashedPassword = await bcrypt.hash(newPassword, 10);
        await User.update({ password: hashedPassword }, { where: { id: userId } });
    }

    /**
     * Changes the password on the person's linked accounts only: the current row
     * plus rows that share its current password. Unlinked rows are untouched.
     */
    async updateLinkedPassword(currentUser, newPassword) {
        const hashedPassword = await bcrypt.hash(newPassword, 10);
        const accounts = await User.findAll({ where: { email: currentUser.email, is_deleted: false } });
        const ids = accounts
            .filter(a => a.id === currentUser.id || (a.password && a.password === currentUser.password))
            .map(a => a.id);
        await User.update({ password: hashedPassword }, { where: { id: ids } });
    }

    /** Email ownership proven (reset code): set the password on every account with that email */
    async updatePasswordForEmail(email, newPassword) {
        const hashedPassword = await bcrypt.hash(newPassword, 10);
        await User.update(
            { password: hashedPassword },
            { where: { email: this.normalizeEmail(email), is_deleted: false } }
        );
    }

    /**
     * Password hash to use for a new account row: if the person already has an
     * account in another company, reuse that password so they sign in the same way.
     * @returns existing hash, or null if the email is new
     */
    async findExistingPasswordHash(email, excludeUserId = null) {
        const existing = await User.findAll({
            where: { email: this.normalizeEmail(email), is_deleted: false },
            order: [['created_at', 'ASC']]
        });
        const other = existing.find(u => u.id !== excludeUserId && u.password);
        return other ? other.password : null;
    }
}

module.exports = new AuthService();
module.exports.FieldError = FieldError;
