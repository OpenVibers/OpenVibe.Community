'use strict';
// Only achievement types already projected by Network; visibility is checked there.
function isAchievementRef(ref) {
    const service = ref && (ref.ref_service || ref.service), type = ref && (ref.ref_type || ref.type);
    return (service === 'quest' && type === 'achievement') || (service === 'games' && ['level', 'achievement'].includes(type))
        || (service === 'inventory' && type === 'item');
}
module.exports = { isAchievementRef };
