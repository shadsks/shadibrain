// ShadiBrain Native Qoder Plugin Adapter.
const { createPlugin } = require("../hermes/plugin");
module.exports = { createQoderPlugin: () => createPlugin("qoder") };
