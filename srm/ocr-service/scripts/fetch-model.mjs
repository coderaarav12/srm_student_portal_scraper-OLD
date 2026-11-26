import { existsSync, mkdirSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const MODEL_URL =
  process.env.CAPTCHA_MODEL_URL ||
  "https://media.githubusercontent.com/media/meetox80/captcha-onnx-ocr/main/models/captcha.onnx";
const EXPECTED_BYTES = 95_401_304;

const moduleDir = path.dirname(fileURLToPath(import.meta.url));
const outputPath = process.env.CAPTCHA_MODEL_PATH
  ? path.resolve(process.env.CAPTCHA_MODEL_PATH)
  : path.resolve(moduleDir, "../models/captcha.onnx");

if (existsSync(outputPath) && statSync(outputPath).size === EXPECTED_BYTES) {
  console.log(`[=] model already present: ${outputPath}`);
  process.exit(0);
}

mkdirSync(path.dirname(outputPath), { recursive: true });
console.log(`[+] downloading model (${EXPECTED_BYTES} bytes)`);
console.log(`    ${MODEL_URL}`);

const response = await fetch(MODEL_URL);
if (!response.ok) {
  console.error(`[-] download failed: HTTP ${response.status}`);
  process.exit(1);
}

const buffer = Buffer.from(await response.arrayBuffer());
if (buffer.length !== EXPECTED_BYTES) {
  console.error(
    `[-] unexpected size ${buffer.length} (expected ${EXPECTED_BYTES}). ` +
      `If this is a Git LFS pointer, set CAPTCHA_MODEL_URL to a real download URL.`
  );
  process.exit(1);
}

writeFileSync(outputPath, buffer);
console.log(`[+] saved ${buffer.length} bytes -> ${outputPath}`);
