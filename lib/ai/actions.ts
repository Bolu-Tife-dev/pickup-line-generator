"use server";

import { OpenAI } from "openai";
import { rateLimiter } from "../upstash";
import { parseFormData } from "../utils";
import {
  chatAnalysisFallbackPrompt,
  chatAnalysisInstructions,
  experimentPrompt,
  promptInstructions,
} from "./instructions";

// Export runtime budget for Vercel (vision calls can take a while)

// Google Gemini (free tier via AI Studio) — OpenAI-compatible endpoint,
// used for BOTH vision (chat screenshot analysis) and text fallback.
// timeout/maxRetries keep primary + fallback inside the 60s Vercel cap:
// image mode does 2 attempts max (12s * 2 = 24s) to stay well under the limit
// on slow mobile/Vercel cold starts.
const gemini = new OpenAI({
  baseURL: "https://generativelanguage.googleapis.com/v1beta/openai/",
  apiKey: process.env.GEMINI_API_KEY!,
  timeout: 12000,
  maxRetries: 0,
});

// Groq (free tier) — fast text-only primary; also a cross-provider vision
// fallback when Gemini is down/slow.
const groq = new OpenAI({
  baseURL: "https://api.groq.com/openai/v1",
  apiKey: process.env.GROQ_API_KEY!,
  timeout: 12000,
  maxRetries: 0,
});

// Groq vision model for the image-mode last resort. If this model is ever
// renamed/deprecated, the call fails harmlessly and the user gets a clear error.
const GROQ_VISION_MODEL = "meta-llama/llama-4-scout-17b-16e-instruct";

function parseChatFrames(chatFrames?: string): string[] {
  if (!chatFrames) return [];
  try {
    const parsed = JSON.parse(chatFrames);
    if (
      Array.isArray(parsed) &&
      parsed.every(
        (f) => typeof f === "string" && f.startsWith("data:image/"),
      )
    ) {
      return parsed as string[];
    }
    return [];
  } catch {
    return [];
  }
}

type VisionContentPart =
  | { type: "text"; text: string }
  | { type: "image_url"; image_url: { url: string } };

type VisionMessage = {
  role: "system" | "user" | "assistant";
  content: string | VisionContentPart[];
};

function buildVisionMessages(
  frames: string[],
  note?: string,
): VisionMessage[] {
  const userNote = note?.trim()
    ? `\nExtra context from the user: "${note.trim().slice(0, 500)}"`
    : "";
  return [
    {
      role: "system",
      content: chatAnalysisInstructions,
    },
    {
      role: "user",
      content: [
        {
          type: "text",
          text: `Here ${frames.length === 1 ? "is 1 screenshot" : `are ${frames.length} frames`} of my chat conversation. Analyze it and write my perfect next message as described.${userNote}`,
        },
        ...frames.map((dataUrl) => ({
          type: "image_url" as const,
          image_url: { url: dataUrl },
        })),
      ],
    },
  ];
}

// Models drift between prompts: some return [{id,text}], some ["..."].
// Accept both shapes everywhere and reduce to plain strings.
function normalizePickupLines(data: unknown): string[] {
  const arr = (data as { pickupLines?: unknown } | null)?.pickupLines;
  if (!Array.isArray(arr)) {
    throw new Error("Response is missing the pickupLines array");
  }
  const texts = arr
    .map((item) => {
      if (typeof item === "string") return item;
      if (
        item &&
        typeof item === "object" &&
        typeof (item as { text?: unknown }).text === "string"
      ) {
        return (item as { text: string }).text;
      }
      return null;
    })
    .filter((t): t is string => !!t && t.trim().length > 0);
  if (texts.length === 0) {
    throw new Error("Response contained no usable pickup lines");
  }
  return texts;
}

// The vibe block only exists in image mode — text mode has no chat to read.
// Tolerant of model drift: accept a bare string, or the fields arriving as
// 'tone'/'analysis' instead of 'mood'/'summary'.
function extractVibe(data: unknown): ChatVibe | undefined {
  const vibe = (data as { vibe?: unknown } | null)?.vibe;
  let mood: unknown;
  let summary: unknown;

  if (typeof vibe === "string") {
    mood = vibe;
  } else if (vibe && typeof vibe === "object") {
    const fields = vibe as { mood?: unknown; tone?: unknown; summary?: unknown; analysis?: unknown };
    mood = fields.mood ?? fields.tone;
    summary = fields.summary ?? fields.analysis;
  }

  const moodText = typeof mood === "string" ? mood.trim() : "";
  const summaryText = typeof summary === "string" ? summary.trim() : "";

  if (!moodText && !summaryText) return undefined;
  return { mood: moodText || "Mixed", summary: summaryText };
}

// IMAGE MODE — screenshot / screen recording analysis (primary).
// Plain JSON mode: Gemini's OpenAI-compatible endpoint rejects the
// json_object+schema combo that Instructor's JSON_SCHEMA mode sends (HTTP 400),
// so ask for JSON directly and validate with the schema ourselves.
async function chatJSON(
  baseURL: string,
  apiKey: string,
  body: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<unknown> {
  const perRequest = AbortSignal.timeout(12000);
  const s = signal ? AbortSignal.any([signal, perRequest]) : perRequest;
  const res = await fetch(`${baseURL.replace(/\/$/, "")}/chat/completions`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify(body),
    signal: s,
  });
  if (!res.ok) {
    const text = await res.text().catch(() => "");
    throw new Error(`${res.status} ${text.slice(0, 200)}`.trim());
  }
  const json = (await res.json()) as {
    choices?: { message?: { content?: string } }[];
  };
  const content = json.choices?.[0]?.message?.content;
  if (!content) throw new Error("Empty model response");
  return JSON.parse(content);
}

async function analyzeChatAndGenerate(
  frames: string[],
  note: string | undefined,
  signal?: AbortSignal,
): Promise<GenerationResult> {
  const parsed = await chatJSON(
    "https://generativelanguage.googleapis.com/v1beta/openai/",
    process.env.GEMINI_API_KEY!,
    {
      model: "gemini-3.1-flash-lite",
      messages: buildVisionMessages(frames, note),
      response_format: { type: "json_object" },
      max_tokens: 2000,
      temperature: 1,
    },
    signal,
  );
  return { lines: normalizePickupLines(parsed), vibe: extractVibe(parsed) };
}

// IMAGE MODE — raw fallback (manual JSON parse + validation)
async function fallbackAnalyzeChat(
  frames: string[],
  note: string | undefined,
  signal?: AbortSignal,
): Promise<GenerationResult> {
  const messages = [
    {
      role: "system" as const,
      content:
        "Given the attached images, you will return fully valid JSON based on the description below. You will return no other prose. Return a valid and fully escaped JSON object that matches the schema.",
    },
    {
      role: "system" as const,
      content: chatAnalysisFallbackPrompt,
    },
    ...buildVisionMessages(frames, note).slice(1),
  ];
  const response = await gemini.chat.completions.create(
    {
      model: "gemini-3.1-flash-lite",
      // The OpenAI v4 types are stricter than Gemini's OpenAI-compatible API
      // eslint-disable-next-line
      messages: messages as any,
      response_format: { type: "json_object" },
      max_tokens: 2000,
      temperature: 1.2,
      top_p: 1,
    },
    { signal },
  );
  try {
    const parsedJson = JSON.parse(response.choices[0].message.content!);
    return { lines: normalizePickupLines(parsedJson), vibe: extractVibe(parsedJson) };
  } catch (error) {
    throw new Error(
      "Try Again - Error parsing JSON response from fallback API",
    );
  }
}

// IMAGE MODE — last-resort cross-provider fallback (Groq vision).
// Used only when both Gemini vision attempts fail (timeout/503/quota) so a
// Gemini hiccup doesn't take down the core screenshot feature.
async function groqVisionFallback(
  frames: string[],
  note: string | undefined,
  signal?: AbortSignal,
): Promise<GenerationResult> {
  const parsed = await chatJSON(
    "https://api.groq.com/openai/v1",
    process.env.GROQ_API_KEY!,
    {
      model: GROQ_VISION_MODEL,
      messages: buildVisionMessages(frames, note),
      response_format: { type: "json_object" },
      max_tokens: 2000,
      temperature: 1,
    },
    signal,
  );
  return { lines: normalizePickupLines(parsed), vibe: extractVibe(parsed) };
}

// TEXT MODE — no screenshot, optional note only (primary: Groq, free + fast)
async function generatePickupLines(
  formData: FormInputProps,
  signal?: AbortSignal,
): Promise<GenerationResult> {
  const note = formData.crushDescription?.trim() || "";
  const direct = await groq.chat.completions.create(
    {
      model: "openai/gpt-oss-120b",
      messages: [
        { role: "system", content: promptInstructions },
        {
          role: "user",
          content: `Description of my crush: ${note}\nStyle of pickup lines: ${
            formData.style || "natural to the context"
          }`,
        },
      ],
      response_format: { type: "json_object" },
      max_tokens: 4000,
      temperature: 1,
    },
    { signal },
  );
  return {
    lines: normalizePickupLines(JSON.parse(direct.choices[0].message.content!)),
  };
}

// TEXT MODE — Gemini fallback (raw JSON mode, parsed + validated manually)
async function fallbackGeneratePickupLines(
  formData: FormInputProps,
  signal?: AbortSignal,
): Promise<GenerationResult> {
  const note = formData.crushDescription?.trim() || "";
  const response = await gemini.chat.completions.create(
    {
      model: "gemini-3.1-flash-lite",
      messages: [
        {
          role: "system",
          content:
            "\n" +
            "          Given a user prompt, you will return fully valid JSON based on the following description.\n" +
            "          You will return no other prose. You will take into account any descriptions or required parameters within the schema\n" +
            "          and return a valid and fully escaped JSON object that matches the schema and those instructions.\n" +
            "\n" +
            "          description: \n" +
            "        ",
        },
        { role: "system", content: experimentPrompt },
        {
          role: "user",
          content: `Description of my crush: ${note}\nStyle of pickup lines: ${
            formData.style || "natural to the context"
          }`,
        },
      ],
      response_format: { type: "json_object" },
      max_tokens: 2000,
      temperature: 1.5,
      // NOTE: no frequency_penalty/top_p — Gemini's OpenAI-compatible endpoint
      // rejects them with HTTP 400 (leftovers from the old Together AI days).
    },
    { signal },
  );
  try {
    const parsedJson = JSON.parse(response.choices[0].message.content!);
    return { lines: normalizePickupLines(parsedJson) };
  } catch (error) {
    throw new Error(
      "Try Again - Error parsing JSON response from fallback API",
    );
  }
}

async function withBudget<T>(
  ms: number,
  fn: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const task = fn(controller.signal);
  // If the budget wins the race, the task may reject later when the signal
  // aborts in-flight requests — swallow that to avoid an unhandled rejection.
  task.catch(() => {});
  try {
    return await Promise.race([
      task,
      new Promise<T>((_, reject) => {
        timer = setTimeout(() => {
          controller.abort();
          reject(new Error("Generation timed out — please try again"));
        }, ms);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
    controller.abort(); // abort any dangling request if we resolved early
  }
}

// Route to the right pipeline based on the presence of chat screenshots.
// Image mode races Gemini + Groq vision in parallel (first valid result wins) so
// a slow/bad-shaped response from one provider doesn't burn the time budget.
// Text mode stays sequential (Groq primary is fast). Hard outer budget + AbortSignal
// ensure we always return before Vercel kills the function.
async function generatePickupLinesWithFallback(
  params: GenerationParams,
): Promise<GenerationResult> {
  const frames = parseChatFrames(params.initialFormState.chatFrames);
  const inImageMode = frames.length > 0;

  return withBudget(45000, async (signal) => {
    if (inImageMode) {
      const note = params.initialFormState.crushDescription;
      // Race both providers; ignore individual failures unless both fail.
      const attempts: Promise<GenerationResult>[] = [
        analyzeChatAndGenerate(frames, note, signal).then((r) => {
          if (r.lines.length > 0) return r;
          throw new Error("Empty result");
        }),
        groqVisionFallback(frames, note, signal).then((r) => {
          if (r.lines.length > 0) return r;
          throw new Error("Empty result");
        }),
      ];
      try {
        return await Promise.any(attempts);
      } catch (err) {
        // All attempts failed — throw the most informative message.
        if (err instanceof AggregateError) {
          const msgs = err.errors
            .map((e) => (e instanceof Error ? e.message : String(e)))
            .filter(Boolean);
          console.log("All image attempts failed:", msgs.join(" | "));
          throw new Error(msgs[0] || "No pickup lines were generated");
        }
        throw err;
      }
    }

    try {
      const result = await generatePickupLines(params.initialFormState, signal);
      if (result.lines.length > 0) return result;
    } catch (error) {
      console.log(
        "Main function failed, trying fallback:",
        error instanceof Error ? error.message : error,
      );
    }

    const fallbackResult = await fallbackGeneratePickupLines(
      params.initialFormState,
      signal,
    );
    if (fallbackResult.lines && fallbackResult.lines.length > 0) {
      return fallbackResult;
    }

    throw new Error("No pickup lines were generated");
  });
}

// Handle Generation Requests
export async function generateOutput(
  prevState: GenerateOutputState,
  formData: FormData,
): Promise<GenerateOutputState> {
  // validate the form data using the schema
  const validatedInputs = parseFormData(formData);

  // Return early if the form data is invalid
  if (!validatedInputs.success) {
    return {
      message: "error",
      errors: validatedInputs.error.flatten().fieldErrors,
    };
  }

  try {
    const frames = parseChatFrames(validatedInputs.data.chatFrames);
    console.log(
      `[generate] mode=${frames.length > 0 ? "image" : "text"} frames=${frames.length}`,
    );
    const result = await generatePickupLinesWithFallback({
      initialFormState: validatedInputs.data,
    });
    return {
      message: "success",
      pickupLines: result.lines,
      vibe: result.vibe,
      InitialFormState: validatedInputs.data,
    };
  } catch (e) {
    console.error(e);
    return {
      message: "error",
      errors: e instanceof Error ? e.message : "Unknown error occurred",
    };
  }
}

// Handle Regeeration Requests
export async function regenerateOutput(
  prevState: GenerateOutputState,
  formData: FormData,
): Promise<GenerateOutputState> {
  try {
    if (!prevState.InitialFormState) {
      throw new Error("Initial form state is missing");
    }

    // Apply Rate Limiting
    const { success, reset, error } = await rateLimiter();

    if (!success) {
      return {
        message: "error",
        pickupLines: prevState.pickupLines,
        vibe: prevState.vibe,
        InitialFormState: prevState.InitialFormState,
        errors: `${error}. Try again at ${new Date(reset).toLocaleTimeString()}`,
      };
    }

    const result = await generatePickupLinesWithFallback({
      initialFormState: prevState.InitialFormState,
    });

    return {
      message: "success",
      pickupLines: result.lines,
      // Same chat, same vibe — keep the analysis we already showed.
      vibe: result.vibe ?? prevState.vibe,
      InitialFormState: prevState.InitialFormState,
    };
  } catch (e) {
    console.error(e);
    return {
      message: "error",
      pickupLines: prevState.pickupLines, // Keep the previous pickup lines
      vibe: prevState.vibe,
      InitialFormState: prevState.InitialFormState,
      errors: e instanceof Error ? e.message : "Unknown error occurred",
    };
  }
}
