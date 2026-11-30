'use strict';

const path = require('path');
const { promisify } = require('util');

function helper(value) {
    return path.basename(value);
}

const cache = {
    get(key) {
        return key;
    },
    clear: () => {},
};

module.exports.readConfig = async function readConfig(file) {
    return promisify(helper)(file);
};

exports.VERSION = '1.0.0';

module.exports = { helper, cache, load: function () {} };
