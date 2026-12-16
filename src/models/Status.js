const { DataTypes } = require('sequelize');
const sequelize = require('../config/db.config');

const Status = sequelize.define('Status', {
    id: {
        type: DataTypes.UUID,
        defaultValue: DataTypes.UUIDV4,
        primaryKey: true
    },
    name: {
        type: DataTypes.STRING,
        allowNull: false
    },
    color: {
        type: DataTypes.STRING,
        defaultValue: '#3B82F6'
    },
    entity_id: {
        type: DataTypes.UUID,
        allowNull: true,
        defaultValue: null
    },
    active: {
        type: DataTypes.BOOLEAN,
        defaultValue: true
    },
    is_deleted: {
        type: DataTypes.BOOLEAN,
        defaultValue: false
    },
    // Display order; the first status is the default for new contacts
    sort_order: {
        type: DataTypes.INTEGER,
        allowNull: false,
        defaultValue: 0
    }
});

Status.LATE_COLUMNS = ['sort_order'];

module.exports = Status;
