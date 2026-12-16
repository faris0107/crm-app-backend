const crypto = require('crypto');
const { Op } = require('sequelize');
const { Otp } = require('../models');

const OTP_TTL_MS = 5 * 60 * 1000; // 5 minutes
const MAX_ATTEMPTS = 5;           // wrong guesses before the code is burned

const hash = (code) => crypto.createHash('sha256').update(String(code)).digest('hex');
const normalize = (email) => String(email || '').trim().toLowerCase();

class OtpService {
    /** Creates a fresh 6-digit code for email + purpose, replacing any earlier one. */
    async issue(email, purpose) {
        const key = normalize(email);
        const code = crypto.randomInt(100000, 1000000).toString();

        await Otp.destroy({ where: { [Op.or]: [{ email: key, purpose }, { expires_at: { [Op.lt]: new Date() } }] } });
        await Otp.create({
            email: key,
            purpose,
            code_hash: hash(code),
            expires_at: new Date(Date.now() + OTP_TTL_MS)
        });
        return code;
    }

    /** True when the code matches; a matching code is used up. Wrong guesses are counted. */
    async verify(email, purpose, code) {
        const key = normalize(email);
        const record = await Otp.findOne({ where: { email: key, purpose } });
        if (!record) return false;

        if (record.expires_at < new Date() || record.attempts >= MAX_ATTEMPTS) {
            await record.destroy();
            return false;
        }

        const expected = Buffer.from(record.code_hash, 'hex');
        const given = Buffer.from(hash(code), 'hex');
        if (!crypto.timingSafeEqual(expected, given)) {
            await record.increment('attempts');
            return false;
        }

        await record.destroy();
        return true;
    }
}

module.exports = new OtpService();
