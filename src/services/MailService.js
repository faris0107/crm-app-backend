const nodemailer = require('nodemailer');

/**
 * Email is optional. Without SMTP settings the server behaves as before: OTPs are only
 * written to the server log. Setting SMTP_HOST, SMTP_PORT, SMTP_USER and SMTP_PASS
 * (optional MAIL_FROM) turns on real emails for OTPs and daily backups.
 *
 * Gmail example: SMTP_HOST=smtp.gmail.com SMTP_PORT=465 SMTP_USER=you@gmail.com
 * SMTP_PASS=<16-character Google "App password">
 */
class MailService {
    constructor() {
        this.transporter = null;
        if (process.env.SMTP_HOST && process.env.SMTP_USER && process.env.SMTP_PASS) {
            const port = parseInt(process.env.SMTP_PORT || '465', 10);
            this.transporter = nodemailer.createTransport({
                host: process.env.SMTP_HOST,
                port,
                secure: port === 465,
                auth: { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS },
                // Fail fast instead of hanging ~2 minutes when the mail server can't be reached
                connectionTimeout: 15000,
                greetingTimeout: 15000,
                socketTimeout: 60000
            });
        }
        this.from = process.env.MAIL_FROM || process.env.SMTP_USER;
    }

    get isConfigured() {
        return !!this.transporter;
    }

    async send(options) {
        if (!this.transporter) throw new Error('Email is not configured on the server (SMTP_* settings)');
        return this.transporter.sendMail({ from: this.from, ...options });
    }

    async sendOTP(to, otp) {
        if (!this.transporter) {
            console.log('------------------------------------------');
            console.log(`[MAIL SERVICE] To: ${to}`);
            console.log(`[MAIL SERVICE] OTP: ${otp}`);
            console.log('------------------------------------------');
            return true;
        }
        await this.send({
            to,
            subject: 'Your Imaniya Kavalai verification code',
            text: `Your verification code is ${otp}. It expires in 5 minutes.\n\nIf you did not request this, you can ignore this email.`
        });
        return true;
    }
}

module.exports = new MailService();
