import { KayakConditions, DayForecast } from "@/types";
import { relativeDayLabel, isDarkSlot } from "@/lib/forecast";
import { getLondonHHMM, hhmmOfISO } from "@/lib/time";
import { isWarningOnDay } from "@/lib/warnings";
import { STATUS_STEPS, THRESHOLDS } from "@/lib/config";
import { degreesToCompass } from "@/lib/weather";
import {
  formatRiverLevel,
  formatTemperature,
  formatWindSpeed,
  whole,
} from "@/lib/units";

// Why /api/briefing couldn't write a summary - the response body of its 503,
// so the panel can say something more useful than "unavailable".
export const BRIEFING_UNAVAILABLE = {
  // The river or weather feed failed on the server.
  DATA: "data-unavailable",
  // No GROQ_API_KEY - the summary isn't set up on this deployment.
  NOT_CONFIGURED: "not-configured",
} as const;

export interface BriefingInputs {
  conditions: KayakConditions;
  currentlyDark: boolean;
  currentTime: string;
  // The daylight window the summary covers: "the rest of today", or - when
  // it's already dark - "later today" or "tomorrow".
  period: string | null;
  // The one or two things the summary is about, most important first, each a
  // line of plain data. Picked here rather than by the model: asked to "pick
  // the one or two most notable factors" from a full hourly table, it read
  // out every factor it was given, so it is only given the ones that matter.
  focus: string[];
}

type Slot = DayForecast["graphData"][number];

// Spelled-out compass directions: the model garbles bare abbreviations when
// turning them into prose ("west-westerly"), so hand it the words instead.
const COMPASS_WORDS: Record<string, string> = {
  N: "north",
  NE: "north-east",
  E: "east",
  SE: "south-east",
  S: "south",
  SW: "south-west",
  W: "west",
  NW: "north-west",
};

const hourOf = (time: string) => parseInt(time.split(":")[0], 10);
const hhmm = (h: number) => `${String(h % 24).padStart(2, "0")}:00`;

const mostCommon = (values: string[]): string | null => {
  const counts = new Map<string, number>();
  for (const v of values) counts.set(v, (counts.get(v) ?? 0) + 1);
  let best: string | null = null;
  for (const [v, n] of counts)
    if (best === null || n > counts.get(best)!) best = v;
  return best;
};

// Which club step a level falls in, and how the club describes it.
function riverBand(level: number): { index: number; words: string } {
  let index = 0;
  STATUS_STEPS.forEach((step, i) => {
    if (level >= step.fromLevel) index = i;
  });
  const words =
    index === 0
      ? "normal for the club's gauge"
      : index === STATUS_STEPS.length - 1
        ? "dangerously high"
        : `${(STATUS_STEPS[index].riverReason ?? "elevated").toLowerCase()} for the club's gauge`;
  return { index, words };
}

// Contiguous runs of hours matching `test`, as "13:00–16:00" (end exclusive).
function runs(slots: Slot[], test: (s: Slot) => boolean): Slot[][] {
  const out: Slot[][] = [];
  let current: Slot[] = [];
  for (const s of slots) {
    if (test(s)) current.push(s);
    else if (current.length) {
      out.push(current);
      current = [];
    }
  }
  if (current.length) out.push(current);
  return out;
}

interface Fact {
  rank: number; // lower is more important
  notable: boolean;
  text: string;
}

function riverFact(
  start: number | undefined,
  slots: Slot[],
  sunsetHHMM: string | null
): Fact | null {
  const from = start ?? slots[0]?.forecastLevel;
  if (from === undefined) return null;
  const last = slots[slots.length - 1];
  const to = last?.forecastLevel ?? from;
  const band = riverBand(Math.max(from, to));
  const moving = Math.abs(to - from) >= THRESHOLDS.RIVER_LEVEL_TREND_THRESHOLD;
  const until = sunsetHHMM
    ? `until sunset at ${sunsetHHMM}`
    : "through the period";
  const trend = moving
    ? `${to > from ? "rising" : "falling"} from ${formatRiverLevel(from)} to ${formatRiverLevel(to)} by ${hhmm(hourOf(last.time) + 1)}`
    : `holding steady around ${formatRiverLevel(from)} ${until}`;
  return {
    rank: band.index >= 2 || moving ? 1.5 : 3,
    notable: band.index > 0 || moving,
    text: `River: ${trend}. That level is ${band.words}.`,
  };
}

function windFact(
  conditions: KayakConditions,
  slots: Slot[],
  currentlyDark: boolean
): Fact | null {
  const speeds = slots
    .map((s) => s.windSpeed)
    .filter((w): w is number => w !== undefined);
  if (!currentlyDark && conditions.windSpeed !== undefined)
    speeds.unshift(conditions.windSpeed);
  if (speeds.length === 0) return null;
  const max = Math.max(...speeds);
  const gusts = slots
    .map((s) => s.windGust)
    .filter((g): g is number => g !== undefined);
  if (!currentlyDark && conditions.windGust !== undefined)
    gusts.unshift(conditions.windGust);
  const maxGust = gusts.length ? Math.max(...gusts) : null;

  const windy = whole(max) >= THRESHOLDS.WIND_HIGH;
  const gusty =
    maxGust !== null && whole(maxGust) >= THRESHOLDS.WIND_GUST_NOTABLE;
  // A light wind is never worth a sentence, even on a quiet day.
  if (!windy && !gusty) return null;
  const compass =
    !currentlyDark && conditions.windDirection !== undefined
      ? degreesToCompass(conditions.windDirection)
      : null;
  const dir = compass ? ` from the ${COMPASS_WORDS[compass] ?? compass}` : "";
  const peak = slots.find((s) => s.windSpeed === max);
  const when = peak ? ` around ${hhmm(hourOf(peak.time))}` : " now";
  const gustText = gusty ? `, gusting to ${formatWindSpeed(maxGust!)}` : "";
  const verdict = windy
    ? "windy for paddling"
    : "a moderate wind with stronger gusts";
  return {
    rank: windy ? 1 : 4,
    notable: true,
    text: `Wind: up to ${formatWindSpeed(max)}${dir}${when}${gustText} - ${verdict}.`,
  };
}

function rainFact(
  conditions: KayakConditions,
  slots: Slot[],
  currentlyDark: boolean
): Fact | null {
  const wet = runs(slots, (s) => s.rain === true);
  const wetNow = !currentlyDark && conditions.rain;
  if (wet.length === 0 && !wetNow) return null;
  const describe = (run: Slot[]) =>
    mostCommon(run.map((s) => s.weatherDescription ?? "rain"))?.toLowerCase() ??
    "rain";

  let text: string;
  if (slots.length > 0 && wet.length === 1 && wet[0].length === slots.length) {
    text = `${describe(wet[0])} throughout`;
  } else if (wet.length === 0) {
    text = `${(conditions.weatherDescription ?? "rain").toLowerCase()} now, dry for the rest of the period`;
  } else {
    text = `${wet
      .map(
        (run) =>
          `${describe(run)} ${hhmm(hourOf(run[0].time))}–${hhmm(hourOf(run[run.length - 1].time) + 1)}`
      )
      .join(", ")}; dry otherwise`;
    if (wetNow && hourOf(wet[0][0].time) !== hourOf(slots[0].time))
      text = `${(conditions.weatherDescription ?? "rain").toLowerCase()} now; then ${text}`;
  }
  return { rank: 2.5, notable: true, text: `Rain: ${text}.` };
}

function temperatureFact(
  conditions: KayakConditions,
  slots: Slot[],
  currentlyDark: boolean
): Fact | null {
  const start =
    !currentlyDark && conditions.temperature !== undefined
      ? conditions.temperature
      : slots[0]?.temperature;
  if (start === undefined) return null;
  const temps = slots
    .map((s) => s.temperature)
    .filter((t): t is number => t !== undefined);
  const peak = temps.length ? Math.max(start, ...temps) : start;
  const peakSlot = slots.find((s) => s.temperature === peak);
  const cold = whole(Math.min(start, peak)) <= THRESHOLDS.TEMP_MODERATE;
  const cool = whole(peak) < THRESHOLDS.TEMP_HIGH;
  const verdict = cold
    ? "cold, with a risk of cold water shock"
    : cool
      ? "cool for paddling - not mild or warm"
      : "warm enough not to count against paddling";
  const trend =
    whole(peak) - whole(start) >= 2 && peakSlot
      ? `${formatTemperature(start)} at first, peaking at ${formatTemperature(peak)} around ${hhmm(hourOf(peakSlot.time))}`
      : `around ${formatTemperature(start)}`;
  return {
    rank: cold ? 2 : 5,
    notable: cold,
    text: `Temperature: ${trend} - ${verdict}.`,
  };
}

// The sky, as a last resort when nothing else is worth saying.
function skyFact(conditions: KayakConditions, slots: Slot[]): Fact | null {
  const sky = mostCommon(
    slots.map((s) => s.weatherDescription).filter((d): d is string => !!d)
  );
  const text = sky ?? conditions.weatherDescription;
  return text
    ? { rank: 6, notable: false, text: `Sky: mostly ${text.toLowerCase()}.` }
    : null;
}

// The one or two facts worth a sentence, most important first. Anything that
// isn't out of the ordinary (a light wind, a normal river) is left out so the
// model can't list it; temperature and then the sky fill in on a quiet day.
export function pickBriefingFocus(
  conditions: KayakConditions,
  slots: Slot[],
  currentlyDark: boolean,
  sunsetHHMM: string | null
): string[] {
  const facts = [
    riverFact(
      currentlyDark ? undefined : conditions.riverLevel,
      slots,
      sunsetHHMM
    ),
    windFact(conditions, slots, currentlyDark),
    rainFact(conditions, slots, currentlyDark),
    temperatureFact(conditions, slots, currentlyDark),
    skyFact(conditions, slots),
  ]
    .filter((f): f is Fact => f !== null)
    .sort((a, b) => a.rank - b.rank);

  const notable = facts.filter((f) => f.notable).slice(0, 2);
  const fillers = facts.filter((f) => !f.notable);
  return [...notable, ...fillers].slice(0, 2).map((f) => f.text);
}

// Everything the AI briefing is written from. Built on the server
// (/api/briefing) from its own conditions data rather than accepted from the
// browser, so a visitor can't put text of their choosing into the prompt.
export function buildBriefingInputs(
  conditions: KayakConditions,
  forecastDays: DayForecast[] | null,
  now: Date = new Date()
): BriefingInputs {
  const currentTime = getLondonHHMM(now);
  // The same answer the status used for its "Dark" reason: both are worked
  // out on the server from the same data, at the same moment.
  const currentlyDark = conditions.dark ?? false;

  // The day being summarised: today, or the next day with daylight in it
  // when it's dark now.
  let targetDayIndex = forecastDays?.length ? 0 : -1;
  if (currentlyDark && forecastDays) {
    targetDayIndex = forecastDays.findIndex((day) =>
      day.graphData.some((pt) => !isDarkSlot(pt))
    );
  }
  const targetDay =
    targetDayIndex >= 0 ? (forecastDays?.[targetDayIndex] ?? null) : null;

  // Naming the period explicitly keeps the summary from reading as if a future
  // day's figures apply right now ("levels will stay low, around 0.33 m in the
  // morning" when the morning in question is tomorrow's).
  const period = !targetDay
    ? null
    : currentlyDark
      ? relativeDayLabel(targetDayIndex)
      : "the rest of today";

  const slots = targetDay?.graphData.filter((pt) => !isDarkSlot(pt)) ?? [];
  const sunsetHHMM = targetDay?.sunset ? hhmmOfISO(targetDay.sunset) : null;
  const focus = pickBriefingFocus(conditions, slots, currentlyDark, sunsetHHMM);

  // Only surface warnings that actually fall within the day being summarised
  // (today, or the next daylight day if it's currently dark) - a warning for
  // later in the week shouldn't show up in "today's" briefing.
  const relevantWarnings = targetDay
    ? conditions.warnings?.filter((w) => isWarningOnDay(w, targetDay.date)) ||
      []
    : [];

  return {
    conditions: { ...conditions, warnings: relevantWarnings },
    currentlyDark,
    currentTime,
    period,
    focus,
  };
}
