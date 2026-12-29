/** Stored in order as JSON on the Service. Answers are keyed by `id`. */
export interface Question {
  id: string;
  type: "text" | "choice" | "checkbox";
  label: string;
  /** A required checkbox must be ticked. */
  required: boolean;
  /** Choice questions only. */
  options?: string[];
}

export const MAX_QUESTIONS = 5;
export const MAX_LABEL = 100;
export const MAX_ANSWER = 255;
export const MIN_OPTIONS = 2;
export const MAX_OPTIONS = 20;
export const MAX_OPTION = 100;

/** Line breaks would let text pose as another line of the event description. */
export const oneLine = (value: string) => value.replace(/\s+/g, " ").trim();

/** Returns null unless every option is usable and unique. */
export function parseOptions(input: unknown): string[] | null {
  if (
    !Array.isArray(input) ||
    input.length < MIN_OPTIONS ||
    input.length > MAX_OPTIONS
  )
    return null;
  const options = input.map((option) =>
    typeof option === "string" ? oneLine(option) : "",
  );
  return options.every((option) => option && option.length <= MAX_OPTION) &&
    new Set(options).size === options.length
    ? options
    : null;
}

function readQuestion(value: unknown): Question | null {
  if (!value || typeof value !== "object") return null;
  const { id, type, label, required, options } = value as Record<
    string,
    unknown
  >;
  if (
    typeof id !== "string" ||
    !/^[\w-]{1,64}$/.test(id) ||
    (type !== "text" && type !== "choice" && type !== "checkbox") ||
    typeof label !== "string" ||
    typeof required !== "boolean"
  )
    return null;
  const text = oneLine(label);
  if (!text || text.length > MAX_LABEL) return null;
  const question: Question = { id, type, label: text, required };
  if (type !== "choice") return question;
  const parsed = parseOptions(options);
  return parsed && { ...question, options: parsed };
}

/** Returns null unless the whole list is valid. */
export function parseQuestions(json: string): Question[] | null {
  let input: unknown;
  try {
    input = JSON.parse(json);
  } catch {
    return null;
  }
  if (!Array.isArray(input) || input.length > MAX_QUESTIONS) return null;
  const questions = input.map(readQuestion).filter((q) => q !== null);
  return questions.length === input.length &&
    new Set(questions.map((q) => q.id)).size === questions.length
    ? questions
    : null;
}

export type Answers = { label: string; answer: string }[];

/** Pairs answers with a Service's questions. Returns null if any is unacceptable. */
export function answerQuestions(
  questions: Question[],
  input: unknown = {},
): Answers | null {
  if (!input || typeof input !== "object" || Array.isArray(input)) return null;
  const given = new Map<string, unknown>(Object.entries(input));
  const known = new Set(questions.map((q) => q.id));
  if ([...given.keys()].some((id) => !known.has(id))) return null;
  const answers: Answers = [];
  for (const { id, type, label, required, options } of questions) {
    const value = given.get(id) ?? "";
    if (type === "checkbox") {
      if (value !== "" && typeof value !== "boolean") return null;
      if (required && value !== true) return null;
      // Reads "I agree: Yes", not "I agree.: Yes".
      if (value !== "")
        answers.push({
          label: label.replace(/\.$/, ""),
          answer: value ? "Yes" : "No",
        });
      continue;
    }
    if (typeof value !== "string" || value.length > MAX_ANSWER) return null;
    if (type === "choice" && value && !options?.includes(value)) return null;
    const answer = oneLine(value);
    if (answer) answers.push({ label, answer });
    else if (required) return null;
  }
  return answers;
}
