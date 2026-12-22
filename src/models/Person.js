const { DataTypes } = require('sequelize');
const sequelize = require('../config/db.config');

const Person = sequelize.define('Person', {
    id: {
        type: DataTypes.UUID,
        defaultValue: DataTypes.UUIDV4,
        primaryKey: true
    },
    name: {
        type: DataTypes.STRING,
        allowNull: false
    },
    text_id: {
        type: DataTypes.STRING,
        allowNull: true
    },
    mobile: {
        type: DataTypes.STRING
    },
    country_code: {
        type: DataTypes.STRING,
        defaultValue: '+91'
    },
    tags: {
        type: DataTypes.JSON,
        defaultValue: [],
        // MariaDB stores JSON as text and returns a string; always give the app an array
        get() {
            const value = this.getDataValue('tags');
            if (typeof value !== 'string') return value;
            try {
                const parsed = JSON.parse(value);
                return Array.isArray(parsed) ? parsed : [];
            } catch (e) {
                return [];
            }
        }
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
    created_by: {
        type: DataTypes.UUID,
        allowNull: true
    },
    updated_by: {
        type: DataTypes.UUID,
        allowNull: true
    },
    referred_by: {
        type: DataTypes.STRING,
        allowNull: true
    },
    notes: {
        type: DataTypes.STRING(500),
        allowNull: true,
        validate: { len: { args: [0, 500], msg: 'Notes cannot exceed 500 characters' } }
    },
    country: {
        type: DataTypes.STRING,
        allowNull: true
    },
    state: {
        type: DataTypes.STRING,
        allowNull: true
    },
    city: {
        type: DataTypes.STRING,
        allowNull: true
    },
    area: {
        type: DataTypes.STRING,
        allowNull: true
    },
    // Next date to follow up with this contact (YYYY-MM-DD), or null
    follow_up_date: {
        type: DataTypes.DATEONLY,
        allowNull: true
    },
    // Outcome of the last call / message, e.g. "Not answered" or a custom text (max 100)
    call_status: {
        type: DataTypes.STRING(100),
        allowNull: true
    },
    message_status: {
        type: DataTypes.STRING(100),
        allowNull: true
    },
    // Where the contact came from (the company's lead source list)
    lead_source_id: {
        type: DataTypes.UUID,
        allowNull: true
    },
    // Optional time of the follow-up ("HH:MM", 24-hour), for the phone reminder
    follow_up_time: {
        type: DataTypes.STRING(5),
        allowNull: true
    },
    // The company's own fields: { [customFieldId]: value }
    custom_fields: {
        type: DataTypes.JSON,
        allowNull: true,
        // MariaDB returns JSON as a string; always give an object (or null)
        get() {
            const value = this.getDataValue('custom_fields');
            if (typeof value !== 'string') return value ?? null;
            try {
                const parsed = JSON.parse(value);
                return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
            } catch (e) {
                return null;
            }
        }
    }
});

// Columns added after the table first existed. sync() won't add these to an
// existing table, so server startup adds any that are missing.
Person.LATE_COLUMNS = ['notes', 'country', 'state', 'city', 'area', 'follow_up_date', 'call_status', 'message_status', 'lead_source_id', 'follow_up_time', 'custom_fields'];

module.exports = Person;
