import type { Detector } from "../model.js";
import { pointlessRethrow, swallowedError } from "./catch.js";
import { debugLeftover } from "./debug-leftover.js";
import { duplicateHelper } from "./duplicate-helper.js";
import { narratingComment } from "./narrating-comment.js";
import { placeholder } from "./placeholder.js";
import { unusedExport } from "./unused-export.js";

export const DETECTORS: readonly Detector[] = [
  narratingComment,
  placeholder,
  swallowedError,
  pointlessRethrow,
  debugLeftover,
  duplicateHelper,
  unusedExport,
];

export const DETECTOR_IDS = DETECTORS.map((d) => d.id);
