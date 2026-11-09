"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.calculateProcessEvery = calculateProcessEvery;
const humanInterval = require("human-interval");
function calculateProcessEvery(input = 5000) {
    if (typeof input === 'number')
        return input;
    return humanInterval(input) || 5000;
}
//# sourceMappingURL=processEvery.js.map