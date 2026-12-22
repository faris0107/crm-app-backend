const { DataTypes } = require('sequelize');
const sequelize = require('../config/db.config');

/**
 * A ready WhatsApp message of a company, e.g. "Hello {name}, ...".
 * {name} = the contact, {my_name} = the staff member sending it, {company} = the company.
 */
const MessageTemplate = sequelize.define('MessageTemplate', {
    id: {
        type: DataTypes.UUID,
        defaultValue: DataTypes.UUIDV4,
        primaryKey: true
    },
    entity_id: {
        type: DataTypes.UUID,
        allowNull: false
    },
    title: {
        type: DataTypes.STRING(60),
        allowNull: false
    },
    body: {
        type: DataTypes.STRING(1000),
        allowNull: false
    },
    sort_order: {
        type: DataTypes.INTEGER,
        allowNull: false,
        defaultValue: 0
    },
    is_deleted: {
        type: DataTypes.BOOLEAN,
        defaultValue: false
    }
});

MessageTemplate.TITLE_MAX = 60;
MessageTemplate.BODY_MAX = 1000;
MessageTemplate.DEFAULTS = [
    { title: 'Greeting', body: 'Hello {name}, this is {my_name} from {company}. Thank you for your interest. When is a good time to talk?' },
    { title: 'Follow-up', body: 'Hello {name}, just following up on our last conversation. Please let me know if you have any questions. - {my_name}, {company}' },
];

module.exports = MessageTemplate;
