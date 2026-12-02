import Groq from "groq-sdk";
import { getConditionsPayload } from "@/lib/conditions";
import { buildKayakData } from "@/lib/buildKayakData";
import {
  BriefingInputs,
  BRIEFING_UNAVAILABLE,
  buildBriefingInputs,
} from "@/lib/briefingInputs";
import {
  londonNow,
  isWarningActiveNow,
  formatWarningTime,
} from "@/lib/warnings";
import {
  DEFAULT_AI_MODEL,
  ALLOWED_AI_MODELS,
  WARNING_AREA,
} from "@/lib/config";

// ── Prompt ────────────────────────────────────────────────────────────────────

// The model is handed only the one or two facts worth saying
// (pickBriefingFocus, lib/briefingInputs.ts), already labelled with the
// club's own judgement - "cool for paddling", "windy for paddling", "slightly
// elevated for the club's gauge" - so all it has to do is word them. Earlier
// versions gave it every reading and the hourly table and asked it to choose
// and to judge by the club's thresholds; it read everything out and called
// 9°C "mild" anyway.
const BRIEFING_PROMPT = `\
Write a two-sentence conditions summary for a canoe club's app, like the one-line summary at the top of a weather app. Use only the facts given below, one sentence for each, in the order given. If only one fact is given, write one sentence.

Rules:
- Each fact ends with a judgement ("cool for paddling", "windy for paddling", "slightly elevated for the club's gauge"). Keep its meaning but say it naturally ("a little above normal", "a cool day", "a blustery afternoon") - don't copy it word for word, and never contradict it. A cool or cold day is never "mild", "pleasant" or "warm".
- Quote figures exactly as written: "9°C", "1.20 m", "18 mph". Turn clock times into plain words ("by mid-afternoon", "until about 3pm", "this evening").
- Write wind direction the British way: "a north-westerly", "a southerly breeze".
- Don't mention anything not in the facts, and don't say whether to paddle - the app's status rating does that.
- If the period isn't "the rest of today", start by naming it ("Tomorrow, ...", "Later today, ...").
- If a Met Office warning is listed, add one short sentence for it, saying whether it's in force now or still to come.
- British English, plain and friendly. No headings, quote marks or preamble.

Examples of the style wanted (the facts behind them differ from yours):
Light drizzle keeps going until about 3pm, then it dries up. The river is a little above normal at 1.20 m and holding steady.
A blustery afternoon, with a south-westerly gusting to 32 mph around 2pm. The river is rising, from 1.10 m to 1.45 m by early evening.
Tomorrow starts cold at 3°C, warming only to 6°C by early afternoon. The river stays steady at its normal level around 0.45 m.`;

// ── Helpers ───────────────────────────────────────────────────────────────────

function buildConditionsParts(req: BriefingInputs): string {
  const { conditions, currentTime, period, focus } = req;

  const now = londonNow();
  const weatherWarnings = conditions.warnings?.length
    ? `Met Office warnings for ${WARNING_AREA}:\n${conditions.warnings
        .map((w) => {
          const status = isWarningActiveNow(w, now)
            ? "in force now"
            : "not yet in force";
          return `- ${w.severity} ${w.type} warning (${status}), ${formatWarningTime(w.validFromISO, w.validFrom)} to ${formatWarningTime(w.validToISO, w.validTo)}`;
        })
        .join("\n")}`
    : null;

  const lines: (string | null)[] = [
    `Current time: ${currentTime}`,
    `Period: ${period ?? "right now"} (daylight hours only)`,
    `Facts:\n${focus.map((f) => `- ${f}`).join("\n")}`,
    weatherWarnings,
  ];

  return lines.filter(Boolean).join("\n\n");
}

/** Strips <think>…</think> blocks from a streaming Groq response. */
async function* stripThinkTags(
  stream: AsyncIterable<{
    choices: Array<{ delta: { content?: string | null } }>;
  }>
): AsyncGenerator<string> {
  let inThink = false;
  let buf = "";

  for await (const chunk of stream) {
    buf += chunk.choices[0]?.delta?.content ?? "";

    let out = "";
    while (buf.length > 0) {
      if (inThink) {
        const end = buf.indexOf("</think>");
        if (end === -1) {
          buf = "";
          break;
        }
        buf = buf.slice(end + 8);
        inThink = false;
      } else {
        const start = buf.indexOf("<think>");
        if (start === -1) {
          out += buf;
          buf = "";
          break;
        }
        out += buf.slice(0, start);
        buf = buf.slice(start + 7);
        inThink = true;
      }
    }

    if (out) yield out;
  }

  if (!inThink && buf) yield buf;
}

// Degrees are written tight against the number ("22°C") everywhere else in
// the app, but the model drifts into "22 °C" often enough that asking it
// nicely isn't sufficient - so the spacing is closed here regardless.
const DEGREE_SPACE = /(\d)[ \t\u00A0\u202F]*(°)[ \t\u00A0\u202F]*([CF])\b/g;
// A chunk can end part-way through a figure ("22 " with "°C" still to come),
// so any tail that could still grow into one waits for the next chunk.
const PARTIAL_DEGREE = /\d[ \t\u00A0\u202F]*(?:°[ \t\u00A0\u202F]*)?$/;

const closeDegreeSpacing = (text: string) =>
  text.replace(DEGREE_SPACE, "$1$2$3");

async function* normaliseUnits(
  stream: AsyncIterable<string>
): AsyncGenerator<string> {
  let held = "";

  for await (const chunk of stream) {
    const buf = held + chunk;
    const partial = PARTIAL_DEGREE.exec(buf);
    const cut = partial ? partial.index : buf.length;
    held = buf.slice(cut);

    const out = closeDegreeSpacing(buf.slice(0, cut));
    if (out) yield out;
  }

  if (held) yield closeDegreeSpacing(held);
}

// ── Summary cache ─────────────────────────────────────────────────────────────

// Every visitor in the same 15-minute data window is summarising identical
// inputs, so completed summaries are cached and replayed instead of paying
// for a fresh model call per visitor. Keyed by a hash of the inputs the
// server built (minus the ever-changing clock time).
//
// The map lives in module scope: on serverless hosting each warm instance
// keeps its own copy, so this is best-effort dedup rather than a guarantee -
// which is fine, it exists to cut costs, not for correctness.
const summaryCache = new Map<
  string,
  { promise: Promise<string>; expires: number }
>();
const SUMMARY_CACHE_TTL_MS = 20 * 60 * 1000;
const SUMMARY_CACHE_MAX_ENTRIES = 50;

async function summaryCacheKey(
  inputs: BriefingInputs,
  model: string
): Promise<string> {
  // currentTime advances every minute and would defeat the cache; within one
  // data window a summary generated a few minutes ago is still the summary.
  // lastUpdated is stamped afresh each time the server assembles the data,
  // and nothing in the prompt reads it.
  const { lastUpdated: _lastUpdated, ...conditions } = inputs.conditions;
  void _lastUpdated;
  const input = JSON.stringify({
    conditions,
    currentlyDark: inputs.currentlyDark,
    period: inputs.period,
    focus: inputs.focus,
    model,
  });
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(input)
  );
  return Buffer.from(digest).toString("hex");
}

function pruneSummaryCache() {
  const now = Date.now();
  for (const [key, entry] of summaryCache) {
    if (entry.expires <= now) summaryCache.delete(key);
  }
  // Map iterates in insertion order, so evicting from the front drops the
  // oldest entries first if pruning expired ones wasn't enough.
  while (summaryCache.size > SUMMARY_CACHE_MAX_ENTRIES) {
    const oldest = summaryCache.keys().next().value;
    if (oldest === undefined) break;
    summaryCache.delete(oldest);
  }
}

// ── Route handler ─────────────────────────────────────────────────────────────

export async function POST(request: Request) {
  if (!process.env.GROQ_API_KEY) {
    return new Response(BRIEFING_UNAVAILABLE.NOT_CONFIGURED, { status: 503 });
  }

  // Only the model is read from the request. Everything the prompt is built
  // from comes from the server's own copy of the conditions, so a visitor
  // can't put text of their choosing into it - or vary the request to miss
  // the summary cache and run up calls on this deployment's API key.
  // Anything but an object with a string `model` - no body, bad JSON, a bare
  // `null` - gets the default model.
  const body: unknown = await request.json().catch(() => null);
  const requested =
    typeof body === "object" &&
    body !== null &&
    typeof (body as { model?: unknown }).model === "string"
      ? (body as { model: string }).model
      : DEFAULT_AI_MODEL;
  const model = ALLOWED_AI_MODELS.includes(requested)
    ? requested
    : DEFAULT_AI_MODEL;

  // The same cached upstream fetches /api/conditions makes, so this is
  // normally a cache hit rather than a fresh call to every source.
  // If a source failed, try once more past the cache, as the client does with
  // /api/conditions/live - otherwise one blip leaves the report unavailable
  // while the rest of the page shows the client's own fallback copy.
  let payload = await getConditionsPayload();
  if (!payload.river || !payload.weather || !payload.futureWeather) {
    const live = await getConditionsPayload({ live: true });
    payload = {
      ...live,
      river: live.river ?? payload.river,
      weather: live.weather ?? payload.weather,
      futureWeather: live.futureWeather ?? payload.futureWeather,
    };
  }
  if (!payload.river || !payload.weather || !payload.futureWeather) {
    return new Response(BRIEFING_UNAVAILABLE.DATA, { status: 503 });
  }
  const { conditions, forecastDays } = buildKayakData({
    river: payload.river,
    weather: payload.weather,
    futureWeather: payload.futureWeather,
    upstream: payload.upstream,
    warnings: payload.warnings,
    fetchedAt: payload.fetchedAt,
  });
  const inputs = buildBriefingInputs(conditions, forecastDays);

  pruneSummaryCache();
  const cacheKey = await summaryCacheKey(inputs, model);
  const cached = summaryCache.get(cacheKey);
  if (cached) {
    try {
      const text = await cached.promise;
      return new Response(text, {
        headers: { "Content-Type": "text/plain; charset=utf-8" },
      });
    } catch {
      // The generation this entry pointed at failed; fall through to retry.
      summaryCache.delete(cacheKey);
    }
  }

  const conditionsParts = buildConditionsParts(inputs);

  const client = new Groq();
  const groqStream = await client.chat.completions.create({
    model,
    // Low: the facts are fixed, so there's nothing for variety to add but drift.
    temperature: 0.3,
    max_tokens: 2048,
    reasoning_effort: "medium",
    stream: true,
    messages: [
      { role: "user", content: `${BRIEFING_PROMPT}\n\n${conditionsParts}` },
    ],
  });

  // Registered before the first chunk arrives so concurrent requests for the
  // same inputs await this generation instead of starting their own.
  let resolveSummary!: (text: string) => void;
  let rejectSummary!: (err: unknown) => void;
  const summaryPromise = new Promise<string>((resolve, reject) => {
    resolveSummary = resolve;
    rejectSummary = reject;
  });
  // An abandoned (client-cancelled) generation rejects this promise; without
  // a handler of its own that's an unhandled rejection crash.
  summaryPromise.catch(() => {});
  summaryCache.set(cacheKey, {
    promise: summaryPromise,
    expires: Date.now() + SUMMARY_CACHE_TTL_MS,
  });

  const encoder = new TextEncoder();
  const readable = new ReadableStream({
    async start(controller) {
      let fullText = "";
      try {
        for await (const text of normaliseUnits(stripThinkTags(groqStream))) {
          fullText += text;
          controller.enqueue(encoder.encode(text));
        }
        controller.close();
        resolveSummary(fullText);
      } catch (err) {
        // Incomplete generations (Groq error, client disconnect) must not be
        // served to the next visitor.
        summaryCache.delete(cacheKey);
        rejectSummary(err);
        controller.error(err);
      }
    },
  });

  return new Response(readable, {
    headers: { "Content-Type": "text/plain; charset=utf-8" },
  });
}
