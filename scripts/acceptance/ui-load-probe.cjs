const Module = require("node:module");
const fs = require("node:fs");
const log = process.env.PI_UI_LOAD_LOG;
const loads = [];
const original = Module._load;
Module._load = function patched(request, ...rest) {
  if (typeof request === "string" && request.includes("@jackice/pi-ui")) loads.push(request);
  return original.call(this, request, ...rest);
};
process.on("exit", () => {
  if (log !== undefined) fs.writeFileSync(log, JSON.stringify(loads));
});
