// Minimal S3-compatible upload (AWS S3, Cloudflare R2, Backblaze B2, MinIO, Wasabi) with Signature Version 4, no dependencies.
// The file is streamed from disk with an unsigned payload hash over TLS, so memory use does not grow with the backup size.
import { createHash, createHmac } from "node:crypto";
import { createReadStream, statSync } from "node:fs";
import { request as httpsRequest } from "node:https";
import { request as httpRequest } from "node:http";

const hmac = (key, data) => createHmac("sha256", key).update(data).digest();
const sha = (data) => createHash("sha256").update(data).digest("hex");
const enc = (s) => encodeURIComponent(s).replace(/[!'()*]/g, (c) => "%" + c.charCodeAt(0).toString(16).toUpperCase());

/** SigV4 for one request. `headers` must already hold host (and x-amz-content-sha256, x-amz-date). Returns the Authorization header value and the signature. */
export function signV4({ method, path, query = "", headers, payloadHash, accessKey, secretKey, region, service = "s3", amzDate }) {
  const names = Object.keys(headers).map((h) => h.toLowerCase()).sort();
  const lower = Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), String(v).trim().replace(/\s+/g, " ")]));
  const canonical = [method, path, query, names.map((n) => `${n}:${lower[n]}\n`).join(""), names.join(";"), payloadHash].join("\n");
  const day = amzDate.slice(0, 8), scope = `${day}/${region}/${service}/aws4_request`;
  const toSign = ["AWS4-HMAC-SHA256", amzDate, scope, sha(canonical)].join("\n");
  const key = hmac(hmac(hmac(hmac("AWS4" + secretKey, day), region), service), "aws4_request");
  const signature = createHmac("sha256", key).update(toSign).digest("hex");
  return { signature, authorization: `AWS4-HMAC-SHA256 Credential=${accessKey}/${scope}, SignedHeaders=${names.join(";")}, Signature=${signature}` };
}

/** Upload `file` to `${endpoint}/${bucket}/${key}` (path-style, which every S3-compatible service accepts). */
export function putFile(file, { endpoint, bucket, key, region = "us-east-1", accessKey, secretKey }) {
  const u = new URL(endpoint);
  const size = statSync(file).size;
  const path = "/" + [bucket, ...key.split("/")].map(enc).join("/");
  const amzDate = new Date().toISOString().replace(/[-:]/g, "").replace(/\.\d+/, "");
  const payloadHash = "UNSIGNED-PAYLOAD";
  const headers = { host: u.host, "content-length": String(size), "x-amz-content-sha256": payloadHash, "x-amz-date": amzDate };
  const { authorization } = signV4({ method: "PUT", path, headers: { host: headers.host, "x-amz-content-sha256": payloadHash, "x-amz-date": amzDate }, payloadHash, accessKey, secretKey, region, amzDate });
  return new Promise((resolve, reject) => {
    const req = (u.protocol === "http:" ? httpRequest : httpsRequest)({ protocol: u.protocol, hostname: u.hostname, port: u.port || undefined, method: "PUT", path, headers: { ...headers, authorization }, timeout: 120_000 }, (res) => {
      const chunks = []; res.on("data", (c) => chunks.length < 20 && chunks.push(c));
      res.on("end", () => (res.statusCode >= 200 && res.statusCode < 300 ? resolve({ status: res.statusCode, key }) : reject(new Error(`Off-site upload failed: HTTP ${res.statusCode} ${Buffer.concat(chunks).toString().slice(0, 160)}`))));
    });
    req.on("timeout", () => req.destroy(new Error("Off-site upload timed out")));
    req.on("error", reject);
    createReadStream(file).on("error", reject).pipe(req);
  });
}
