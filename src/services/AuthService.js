const jwt = require('jsonwebtoken');
const bcrypt = require('bcryptjs');
const { OAuth2Client } = require('google-auth-library');
const { User, Entity, Role } = require('../models');
require('dotenv').config();

const client = new OAuth2Client(process.env.GOOGLE_CLIENT_ID);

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

        const refreshToken = jwt.sign(
            { id: user.id, amr },
            process.env.JWT_REFRESH_SECRET,
            { expiresIn: process.env.JWT_REFRESH_EXPIRES_IN }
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

    /** Accounts whose password matches (password login) */
    async findAccountsByPassword(email, password) {
        const accounts = await this.findAccountsByEmail(email);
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

    async updateRefreshToken(userId, token) {
        await User.update({ refresh_token: token }, { where: { id: userId } });
    }

    /** @returns {{ user, amr }} */
    async verifyRefreshToken(token) {
        try {
            const decoded = jwt.verify(token, process.env.JWT_REFRESH_SECRET);
            // Role must be included, otherwise the new access token falls back to 'L1'
            const user = await User.findByPk(decoded.id, { include: ACCOUNT_INCLUDE });
            if (!user || !user.active || user.is_deleted || user.refresh_token !== token) {
                throw new Error('Invalid refresh token');
            }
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
