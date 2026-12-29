// Run via processHandler([process.execPath, absolutePathToThisFile]).
import type { Input, Result } from "../src/types";

const input: Input = await Bun.stdin.json();
const text = input.inputs.map((fact) => fact.summary).join("\n");
const words = [...new Intl.Segmenter("zh", { granularity: "word" }).segment(text)].filter(
  (segment) => segment.isWordLike,
).length;
const result: Result = {
  topic: "analysis",
  type: "words.counted",
  summary: JSON.stringify({ words, characters: [...text].length }),
};
console.log(JSON.stringify(result));
