const { DataTypes } = require('sequelize');
const sequelize = require('../config/db.config');

/**
 * A field a company adds to its contacts, e.g. "Course interested" (choice) or "Budget" (number).
 * Values are kept on the contact in custom_fields: { [field id]: value }.
 */
const CustomField = sequelize.define('CustomField', {
    id: {
        type: DataTypes.UUID,
        defaultValue: DataTypes.UUIDV4,
        primaryKey: true
    },
    entity_id: {
        type: DataTypes.UUID,
        allowNull: false
    },
    label: {
        type: DataTypes.STRING(60),
        allowNull: false
    },
    // text | number | date | choice (can't be changed later, so saved values stay valid)
    type: {
        type: DataTypes.STRING(10),
        allowNull: false,
        defaultValue: 'text'
    },
    // The choices of a "choice" field
    options: {
        type: DataTypes.JSON,
        allowNull: true,
        // MariaDB returns JSON as a string; always give an array (or null)
        get() {
            const value = this.getDataValue('options');
            if (typeof value !== 'string') return value ?? null;
            try {
                const parsed = JSON.parse(value);
                return Array.isArray(parsed) ? parsed : null;
            } catch (e) {
                return null;
            }
        }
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

CustomField.TYPES = ['text', 'number', 'date', 'choice'];
CustomField.LABEL_MAX = 60;
CustomField.TEXT_MAX = 500;
CustomField.OPTION_MAX = 100;
CustomField.OPTIONS_MAX = 50;
CustomField.MAX_PER_COMPANY = 30;

module.exports = CustomField;
