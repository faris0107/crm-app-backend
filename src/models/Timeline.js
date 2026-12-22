const { DataTypes } = require('sequelize');
const sequelize = require('../config/db.config');

const Timeline = sequelize.define('Timeline', {
    id: {
        type: DataTypes.UUID,
        defaultValue: DataTypes.UUIDV4,
        primaryKey: true
    },
    action: {
        type: DataTypes.STRING,
        allowNull: false
    },
    entity_id: {
        type: DataTypes.UUID,
        allowNull: false
    },
    // What kind of work this entry was, for the activity report, e.g. ",call,status,"
    // (commas around each kind, so a LIKE '%,status,%' matches exactly)
    kinds: {
        type: DataTypes.STRING(120),
        allowNull: true
    }
});

Timeline.LATE_COLUMNS = ['kinds'];
Timeline.KINDS = ['call', 'call_result', 'message', 'status', 'followup_set', 'followup_done', 'note', 'created', 'assigned', 'edit'];
/** [ 'call', 'status' ] -> ',call,status,' (null when empty) */
Timeline.kindsText = (list) => {
    const unique = [...new Set((list || []).filter(Boolean))];
    return unique.length ? `,${unique.join(',')},` : null;
};

module.exports = Timeline;
