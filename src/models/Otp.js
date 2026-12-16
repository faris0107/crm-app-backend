const { DataTypes } = require('sequelize');
const sequelize = require('../config/db.config');

// One-time codes for OTP login and password reset. Stored in the database so they
// survive server restarts (Render restarts and sleeps the instance).
const Otp = sequelize.define('Otp', {
    id: {
        type: DataTypes.UUID,
        defaultValue: DataTypes.UUIDV4,
        primaryKey: true
    },
    email: {
        type: DataTypes.STRING,
        allowNull: false
    },
    purpose: {
        type: DataTypes.STRING(20),
        allowNull: false
    },
    // SHA-256 of the code; the code itself is never stored
    code_hash: {
        type: DataTypes.STRING(64),
        allowNull: false
    },
    expires_at: {
        type: DataTypes.DATE,
        allowNull: false
    },
    attempts: {
        type: DataTypes.INTEGER,
        allowNull: false,
        defaultValue: 0
    }
}, {
    indexes: [{ fields: ['email', 'purpose'] }]
});

module.exports = Otp;
