const { DataTypes } = require('sequelize');
const sequelize = require('../config/db.config');

/** One note on a contact. Notes are kept as a history; they can be deleted, not edited. */
const PersonNote = sequelize.define('PersonNote', {
    id: {
        type: DataTypes.UUID,
        defaultValue: DataTypes.UUIDV4,
        primaryKey: true
    },
    person_id: {
        type: DataTypes.UUID,
        allowNull: false
    },
    entity_id: {
        type: DataTypes.UUID,
        allowNull: false
    },
    user_id: {
        type: DataTypes.UUID,
        allowNull: true
    },
    text: {
        type: DataTypes.STRING(1000),
        allowNull: false
    },
    // Milliseconds, so notes written in the same second still sort newest first
    createdAt: {
        type: DataTypes.DATE(3),
        field: 'created_at'
    },
    updatedAt: {
        type: DataTypes.DATE(3),
        field: 'updated_at'
    }
});

PersonNote.MAX_LENGTH = 1000;

module.exports = PersonNote;
