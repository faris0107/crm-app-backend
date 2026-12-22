const AuthService = require('../services/AuthService');
const MailService = require('../services/MailService');
const OtpService = require('../services/OtpService');
const logger = require('../utils/logger');

/**
 * Signs in to one account, or asks the person to choose a company first.
 * entity_id in the request body: absent = not chosen yet, null = system account.
 */
const respondWithAccount = async (res, accounts, body, amr) => {
    const companies = accounts
        .map(a => AuthService.toCompanyOption(a))
        .sort((a, b) => a.name.localeCompare(b.name));
    const entityId = Object.prototype.hasOwnProperty.call(body, 'entity_id') ? body.entity_id : undefined;

    let account;
    try {
        account = AuthService.pickAccount(accounts, entityId);
    } catch (e) {
        return res.status(403).json({ message: e.message });
    }

    if (!account) {
        return res.json({ requiresCompanySelection: true, companies });
    }

    const tokens = AuthService.generateTokens(account, amr);
    await AuthService.updateRefreshToken(account.id, tokens.refreshToken);
    logger.info(`Login successful for user ID: ${account.id}`);

    return res.json({
        ...tokens,
        user: AuthService.toUserPayload(account),
        companies
    });
};

/**
 * @swagger
 * /api/auth/verify-entity:
 *   post:
 *     summary: Verify organization entity code
 *     tags: [Auth]
 */
exports.verifyEntity = async (req, res) => {
    try {
        // The route validates `code`; accept the older `entityCode` name too
        const code = req.body.code || req.body.entityCode;
        const entity = await AuthService.verifyEntity(code);
        res.json({ success: true, entity: { id: entity.id, name: entity.name } });
    } catch (error) {
        res.status(400).json({ message: error.message });
    }
};

// "login" is a User ID or an email; older app versions send "email"
const loginIdentifier = (body) => String(body.login || body.email || '').trim();

exports.login = async (req, res) => {
    try {
        const { password } = req.body;
        const identifier = loginIdentifier(req.body);
        const accounts = await AuthService.findAccountsByPassword(identifier, password);
        if (accounts.length === 0) throw new Error('Invalid User ID / email or password');

        await respondWithAccount(res, accounts, req.body, 'password');
    } catch (error) {
        logger.error(`Login failed for: ${loginIdentifier(req.body)}. Error: ${error.message}`);
        res.status(401).json({ message: error.message });
    }
};

exports.googleLogin = async (req, res) => {
    try {
        const { idToken } = req.body;
        const payload = await AuthService.verifyGoogleToken(idToken);
        const accounts = await AuthService.findGoogleAccounts(payload);

        await respondWithAccount(res, accounts, req.body, 'google');
    } catch (error) {
        logger.error(`Google Login attempt failed: ${error.message}`);
        res.status(400).json({ message: error.message || 'Social authentication failed' });
    }
};

/** Companies the signed-in person can switch to */
exports.getMyCompanies = async (req, res) => {
    try {
        const accounts = await AuthService.findLinkedAccounts(req.user.id, req.user.amr);
        res.json(accounts
            .map(a => AuthService.toCompanyOption(a))
            .sort((a, b) => a.name.localeCompare(b.name)));
    } catch (error) {
        res.status(400).json({ message: error.message });
    }
};

/** Issue a session for the person's account in another company */
exports.switchCompany = async (req, res) => {
    try {
        if (!Object.prototype.hasOwnProperty.call(req.body, 'entity_id')) {
            return res.status(400).json({ message: 'entity_id is required' });
        }
        const accounts = await AuthService.findLinkedAccounts(req.user.id, req.user.amr);
        await respondWithAccount(res, accounts, req.body, req.user.amr || 'password');
    } catch (error) {
        res.status(400).json({ message: error.message });
    }
};

exports.requestOTP = async (req, res) => {
    try {
        const { email, entityId } = req.body;
        await AuthService.findUserByEmail(email, entityId);

        const otp = await OtpService.issue(email, 'login');
        await MailService.sendOTP(email, otp);
        res.json({ success: true, message: 'OTP has been sent' });
    } catch (error) {
        res.status(400).json({ message: error.message });
    }
};

exports.verifyOTP = async (req, res) => {
    try {
        const { email, otp, entityId } = req.body;
        if (!(await OtpService.verify(email, 'login', otp))) {
            return res.status(400).json({ message: 'Invalid or expired OTP' });
        }

        const user = await AuthService.findUserByEmail(email, entityId);
        const tokens = AuthService.generateTokens(user);

        await AuthService.updateRefreshToken(user.id, tokens.refreshToken);

        res.json({
            ...tokens,
            user: AuthService.toUserPayload(user)
        });
    } catch (error) {
        res.status(400).json({ message: error.message });
    }
};

exports.refreshToken = async (req, res) => {
    try {
        const { refreshToken } = req.body;
        const { user, amr } = await AuthService.verifyRefreshToken(refreshToken);
        const tokens = AuthService.generateTokens(user, amr);

        // Replace this device's token only; other devices stay signed in
        await AuthService.updateRefreshToken(user.id, tokens.refreshToken, refreshToken);
        res.json(tokens);
    } catch (error) {
        res.status(401).json({ message: error.message });
    }
};

// Signs this device out: its refresh token stops working (other devices are not affected)
exports.logout = async (req, res) => {
    try {
        await AuthService.revokeRefreshToken(req.body?.refreshToken);
    } catch (error) {
        // Signing out on the phone happens anyway
    }
    res.json({ message: 'Signed out' });
};

exports.changePassword = async (req, res) => {
    try {
        const { oldPassword, newPassword } = req.body;
        if (!newPassword) {
            return res.status(400).json({ message: 'New password is required' });
        }
        if (oldPassword === newPassword) {
            return res.status(400).json({ message: 'New password cannot be the same as the old password' });
        }

        // The signed-in account (by id: with several companies, email alone is ambiguous)
        const { User } = require('../models');
        const user = await User.findByPk(req.user.id);
        if (!user || user.is_deleted) throw new Error('Account not found');

        await AuthService.verifyPassword(user, oldPassword);
        await AuthService.updateLinkedPassword(user, newPassword);

        res.json({ success: true, message: 'Password changed successfully' });
    } catch (error) {
        res.status(400).json({ message: error.message });
    }
};

exports.forgotPasswordRequest = async (req, res) => {
    try {
        // Email or User ID
        const email = await AuthService.emailForIdentifier(req.body.login || req.body.email);
        if (!email) throw new Error('No account found for this User ID / email');
        await AuthService.findUserByEmailOnly(email);

        const otp = await OtpService.issue(email, 'reset');
        await MailService.sendOTP(email, otp);
        // Masked, so a User ID alone does not reveal the full address: ra***@gmail.com
        const [local, domain] = email.split('@');
        const masked = `${local.slice(0, 2)}${'*'.repeat(Math.max(local.length - 2, 3))}@${domain}`;
        res.json({ success: true, message: 'Password reset OTP has been generated', sent_to: masked });
    } catch (error) {
        res.status(400).json({ message: error.message });
    }
};

exports.forgotPasswordReset = async (req, res) => {
    try {
        const email = await AuthService.emailForIdentifier(req.body.login || req.body.email);
        const { otp, newPassword } = req.body;
        if (!email) return res.status(400).json({ message: 'Invalid or expired OTP' });
        if (!newPassword) {
            return res.status(400).json({ message: 'New password is required' });
        }
        if (!(await OtpService.verify(email, 'reset', otp))) {
            return res.status(400).json({ message: 'Invalid or expired OTP' });
        }

        // The code proves the person owns the email: reset it on all their company accounts
        await AuthService.updatePasswordForEmail(email, newPassword);

        res.json({ success: true, message: 'Password has been reset successfully' });
    } catch (error) {
        res.status(400).json({ message: error.message });
    }
};
