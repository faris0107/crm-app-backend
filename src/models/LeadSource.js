const { DataTypes } = require('sequelize');
const sequelize = require('../config/db.config');

/** Where a contact came from (Referral, Walk-in, Facebook...). Each company manages its own list. */
const LeadSource = sequelize.define('LeadSource', {
    id: {
        type: DataTypes.UUID,
        defaultValue: DataTypes.UUIDV4,
        primaryKey: true
    },
    name: {
        type: DataTypes.STRING(100),
        allowNull: false
    },
    entity_id: {
        type: DataTypes.UUID,
        allowNull: false
    },
    active: {
        type: DataTypes.BOOLEAN,
        defaultValue: true
    },
    is_deleted: {
        type: DataTypes.BOOLEAN,
        defaultValue: false
    },
    sort_order: {
        type: DataTypes.INTEGER,
        allowNull: false,
        defaultValue: 0
    }
});

LeadSource.DEFAULTS = ['Referral', 'Walk-in', 'Phone call', 'WhatsApp', 'Facebook', 'Instagram', 'Website', 'Other'];

module.exports = LeadSource;
