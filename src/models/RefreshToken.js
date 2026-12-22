const { DataTypes } = require('sequelize');
const sequelize = require('../config/db.config');

/**
 * One signed-in device. Each phone keeps its own refresh token, so signing in on a
 * second phone no longer signs the first one out. Only a hash of the token is stored.
 */
const RefreshToken = sequelize.define('RefreshToken', {
    id: {
        type: DataTypes.UUID,
        defaultValue: DataTypes.UUIDV4,
        primaryKey: true
    },
    user_id: {
        type: DataTypes.UUID,
        allowNull: false
    },
    token_hash: {
        type: DataTypes.STRING(64),
        allowNull: false
    },
    expires_at: {
        type: DataTypes.DATE,
        allowNull: false
    },
    last_used_at: {
        type: DataTypes.DATE,
        allowNull: true
    }
}, {
    indexes: [{ fields: ['token_hash'] }, { fields: ['user_id'] }]
});

// Sign-ins kept per account; the oldest is dropped beyond this
RefreshToken.MAX_PER_USER = 10;

module.exports = RefreshToken;
