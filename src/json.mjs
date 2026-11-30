import { InputError } from "./common.mjs";

// Preserve user IDs and quotas before JavaScript can round large JSON numbers.
export function exactJson(raw) {
  if (typeof raw !== "string" || raw.length > 1024 * 1024) throw new InputError(502, "上游 JSON 过大或缺失");
  JSON.parse(raw);
  return JSON.parse(raw.replace(/"(?:[^"\\]|\\.)*"|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/g,
    token => token[0] === '"' ? token : `"${token}"`));
}
