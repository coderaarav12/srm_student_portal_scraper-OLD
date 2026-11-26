import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as ort from "onnxruntime-node";
import sharp from "sharp";

/**
 * SRM portal CAPTCHA OCR.
 *
 * Model: CRNN exported to ONNX, input 1x3x32x128 (RGB), output
 * [1, sequence, classes]. Classes 0..65 are EOS + the 62-character charset +
 * UNK/BOS/PAD, matching the original project's tokenizer.
 */

const MODEL_HEIGHT = 32;
const MODEL_WIDTH = 128;
const CHARSET =
  "0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ";
const TOKENS = ["[E]", ...[...CHARSET], "[UNK]", "[B]", "[P]"];
const EOS_ID = 0;

const moduleDir = path.dirname(fileURLToPath(import.meta.url));

export function resolveModelPath() {
  if (process.env.CAPTCHA_MODEL_PATH) {
    return path.resolve(process.env.CAPTCHA_MODEL_PATH);
  }
  const candidates = [
    path.resolve(process.cwd(), "models/captcha.onnx"),
    path.resolve(moduleDir, "../models/captcha.onnx"),
    path.resolve(moduleDir, "../../models/captcha.onnx"),
  ];
  return candidates.find((candidate) => existsSync(candidate)) ?? candidates[0];
}

let sessionPromise = null;
let inferenceQueue = Promise.resolve();

async function getSession() {
  if (!sessionPromise) {
    const modelPath = resolveModelPath();
    if (!existsSync(modelPath)) {
      throw new Error(
        `CAPTCHA model not found at ${modelPath}. Run "npm run fetch:model" first.`
      );
    }
    sessionPromise = ort.InferenceSession.create(modelPath);
  }
  return sessionPromise;
}

/** Loads the model and warms it up so the first real request is fast. */
export async function initCaptchaOcr() {
  const session = await getSession();
  const inputName = session.inputNames[0];
  const zeros = new Float32Array(3 * MODEL_HEIGHT * MODEL_WIDTH);
  await session.run({
    [inputName]: new ort.Tensor("float32", zeros, [1, 3, MODEL_HEIGHT, MODEL_WIDTH]),
  });
  return { modelPath: resolveModelPath(), inputName };
}

function decode(processed) {
  const sequenceLength = processed.dims[1];
  const classCount = processed.dims[2];
  const ids = [];
  const maxProbabilities = [];

  for (let step = 0; step < sequenceLength; step++) {
    const base = step * classCount;
    let bestIndex = 0;
    let bestValue = -Infinity;

    for (let c = 0; c < classCount; c++) {
      const value = processed.data[base + c];
      if (value > bestValue) {
        bestValue = value;
        bestIndex = c;
      }
    }

    let sum = 0;
    for (let c = 0; c < classCount; c++) {
      sum += Math.exp(processed.data[base + c] - bestValue);
    }

    ids.push(bestIndex);
    maxProbabilities.push(1 / sum);
  }

  const eosIndex = ids.indexOf(EOS_ID);
  const end = eosIndex < 0 ? ids.length : eosIndex;
  const text = ids
    .slice(0, end)
    .map((id) => TOKENS[id] ?? "")
    .join("");
  const confidence =
    end === 0
      ? 0
      : maxProbabilities.slice(0, end).reduce((a, b) => a + b, 0) / end;

  return { text, confidence: Number(confidence.toFixed(4)) };
}

/**
 * Solves one CAPTCHA image. Accepts a raw base64 string or a data URL.
 * Returns { text, confidence }.
 */
export async function solveCaptcha(image) {
  const session = await getSession();

  if (typeof image !== "string" || !image.trim()) {
    throw new Error("image is required");
  }

  const base64 = image
    .replace(/^data:image\/[a-zA-Z0-9.+-]+;base64,/, "")
    .trim();
  const buffer = Buffer.from(base64, "base64");
  if (!buffer.length) {
    throw new Error("image could not be decoded");
  }

  const run = async () => {
    const { data } = await sharp(buffer)
      .resize(MODEL_WIDTH, MODEL_HEIGHT, { fit: "fill" })
      .removeAlpha()
      .raw()
      .toBuffer({ resolveWithObject: true });

    const tensor = new Float32Array(3 * MODEL_HEIGHT * MODEL_WIDTH);
    const pixelLength = MODEL_HEIGHT * MODEL_WIDTH;

    for (let index = 0; index < pixelLength; index++) {
      const source = index * 3;
      tensor[index] = (data[source] / 255 - 0.5) / 0.5;
      tensor[pixelLength + index] = (data[source + 1] / 255 - 0.5) / 0.5;
      tensor[2 * pixelLength + index] = (data[source + 2] / 255 - 0.5) / 0.5;
    }

    const output = await session.run({
      [session.inputNames[0]]: new ort.Tensor("float32", tensor, [
        1,
        3,
        MODEL_HEIGHT,
        MODEL_WIDTH,
      ]),
    });

    return decode(output[session.outputNames[0]]);
  };

  // Serialize inference so concurrent requests do not spike CPU/memory.
  const result = inferenceQueue.then(run, run);
  inferenceQueue = result.then(
    () => undefined,
    () => undefined
  );
  return result;
}
