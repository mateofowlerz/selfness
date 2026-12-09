import { randomBytes } from "node:crypto";
import { register } from "rmapi-js";

const code = process.argv[2];
if (!code) {
  console.error("usage: node scripts/remarkable-register.mjs <8-letter code from my.remarkable.com/device/browser/connect>");
  process.exit(1);
}
const token = await register(code, { deviceDesc: "browser-chrome" });
console.log(`REMARKABLE_DEVICE_TOKEN=${token}`);
console.log(`REMARKABLE_SEND_TOKEN=${randomBytes(24).toString("base64url")}`);
