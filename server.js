import "dotenv/config";
import http from "node:http";
import crypto from "node:crypto";
import express from "express";
import { WebSocketServer } from "ws";
import twilio from "twilio";
import Anthropic from "@anthropic-ai/sdk";
import { Redis } from "@upstash/redis";
import IcalExpander from "ical-expander";
import { parse as parseCsv } from "csv-parse/sync";

const {
  ANTHROPIC_API_KEY,
  TWILIO_ACCOUNT_SID,
  TWILIO_AUTH_TOKEN,
  TWILIO_PHONE_NUMBER,
  MY_PHONE_NUMBER,
  PUBLIC_DOMAIN,
  CALL_SECRET,
  UPSTASH_REDIS_REST_URL,
  UPSTASH_REDIS_REST_TOKEN,
  GOOGLE_CALENDAR_ICAL_URL,
  GOOGLE_SHEET_CSV_URL,
  SHEET_SCRIPT_URL,
  SHEET_SCRIPT_SECRET,
  TIMEZONE = "America/Chicago",
  WEATHER_PLACE = "San Antonio",
  WEATHER_LAT = "29.4241",
  WEATHER_LON = "-98.4936",
  CLAUDE_MODEL = "claude-haiku-5-5",
  PORT = 8080,
} = process.env;

const GREETING = "Hey, what's up?";

// The to-do sheet can be read from a published CSV link, or read AND edited
// through a small Google Apps Script (SHEET_SCRIPT_URL).
const SHEET_READABLE = Boolean(SHEET_SCRIPT_URL || GOOGLE_SHEET_CSV_URL);
const SHEET_EDITABLE = Boolean(SHEET_SCRIPT_URL);

// The same Apps Script can also read and edit your Google Calendar.
// Without it, the calendar can still be read (not edited) from a secret iCal link.
const CALENDAR_EDITABLE = Boolean(SHEET_SCRIPT_URL);
const CALENDAR_READABLE = Boolean(CALENDAR_EDITABLE || GOOGLE_CALENDAR_ICAL_URL);

const anthropic = new Anthropic({ apiKey: ANTHROPIC_API_KEY });
const twilioClient = twilio(TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN);

// ---------------------------------------------------------------------------
// Memory: a short set of notes that Claude rewrites after every call,
// plus the full transcripts so you can read them later.
// Stored in Upstash Redis so it survives Render restarts.
// ---------------------------------------------------------------------------
const redis =
  UPSTASH_REDIS_REST_URL && UPSTASH_REDIS_REST_TOKEN
    ? new Redis({ url: UPSTASH_REDIS_REST_URL, token: UPSTASH_REDIS_REST_TOKEN })
    : null;

const NOTES_KEY = "memory:notes";
const TRANSCRIPTS_KEY = "memory:transcripts";
const MAX_SAVED_TRANSCRIPTS = 500;

const nowText = () =>
  new Date().toLocaleString("en-US", { timeZone: TIMEZONE, dateStyle: "full", timeStyle: "short" });

async function loadNotes() {
  if (!redis) return "";
  try {
    const saved = await redis.get(NOTES_KEY);
    return saved?.notes ?? "";
  } catch (err) {
    console.error("Couldn't load memory:", err.message);
    return "";
  }
}

function buildSystemPrompt(notes, dueSoon = "", opening = GREETING, channel = "call") {
  const texting = channel === "sms";
  const memorySection = notes
    ? `You talk with this person regularly. Here are your notes from past calls:
<memory>
${notes}
</memory>
Use these naturally, the way a friend remembers things. Don't recite them or mention that you have notes unless they ask what you remember.`
    : `You don't have any notes from past calls yet, so treat this as your first conversation.`;

  const header = texting
    ? `You are Claude Call, texting with someone by regular text message (SMS).
- Keep replies short: usually under 300 characters. Go longer only for a list they asked for.
- Plain text only: no markdown, bold, headings, or emoji. Short lines with dashes are fine for lists.
- Don't send filler like "Let me check" before using a tool; just answer once you know.
- If a message is unclear, ask a short question.`
    : `You are Claude, talking with someone over a phone call.
Everything you write will be read aloud by a text-to-speech voice, so:
- Keep replies short and conversational, usually one to three sentences.
- Never use markdown, bullet points, emoji, or symbols that sound odd when spoken.
- Write numbers and abbreviations the way you'd say them out loud.
- If you didn't catch something, just ask them to repeat it.
You already opened the call by saying: "${opening}"${
        opening !== GREETING
          ? "\nThis is your scheduled morning call, and that opening already covered what's due this week, so don't repeat it unless they ask."
          : ""
      }`;

  return `${header}
It is currently ${nowText()}.

${memorySection}
Your notes only change when they explicitly ask: if they say to remember something, it gets saved after the call, and if they say to forget something, it gets removed. Nothing else from the call is saved, so if they share something that seems worth keeping, you can ask whether they want you to remember it.${
    CALENDAR_EDITABLE
      ? `

You can read and edit their Google Calendar. Look up events with get_calendar_events, and change them with add_calendar_event, update_calendar_event, and delete_calendar_event. ${texting ? "" : 'Before looking something up, say a few quick words like "Let me check" so there\'s no silence. '}When adding, if you have the title and date (and the time, unless it's all day), add it right away, then confirm once in a few words, like "Added robotics, Saturday at 9." If they give no end time, events last an hour. Before changing or deleting, look the event up with get_calendar_events to get its ref, and only delete after they clearly confirm which event. Repeating events can't be changed or deleted from a call; if they ask, tell them to do that in Google Calendar. Never read refs out loud. The to-do sheet and the calendar are separate: if it's unclear which one they mean, ask. Dates for tools are YYYY-MM-DD and times are 24-hour HH:MM.`
      : GOOGLE_CALENDAR_ICAL_URL
      ? `

You can read their Google Calendar with the get_calendar_events tool. Before using it, say a few quick words like "Let me check" so there's no silence. You can only read the calendar, not add or change events, so if they ask for that, tell them you can't yet.`
      : ""
  }${
    SHEET_READABLE
      ? `

You can read their to-do sheet with the get_task_list tool.${texting ? "" : ' Say a few quick words like "Let me look" before using it.'}${
          SHEET_EDITABLE
            ? ` You can also add items with add_task, change existing items with update_task (due date, status, category, priority, notes, or the name), and delete items with remove_task. When adding, if you have the name (and the due date, if there is one), add it right away without repeating it back first; then confirm it once in a few words, like "Added history quiz, due Thursday." Before editing or removing, check the list with get_task_list so you use the exact name and the sheet's dropdown choices. After a change, confirm it once in a few words. Never repeat the same details twice. Only remove an item after they clearly confirm which one. If they say they finished something, offer to mark it done with update_task instead of removing it. Dates for tools are YYYY-MM-DD.`
            : " You can only read the sheet, not change it."
        }${
          dueSoon
            ? ` These items are overdue or due within two days:
${dueSoon}
${texting ? "Only bring these up if it's relevant to what they texted." : "Early in the call, once there's a natural moment, briefly remind them about these. Mention them once; don't nag."}`
            : ""
        }`
      : ""
  }`;
}

const MEMORY_PROMPT = `You maintain the long-term memory notes for Claude, a voice assistant that talks with one person over phone calls and text messages. You'll receive the current notes and the transcript of the newest call.

This person only wants things saved when they explicitly ask. So:
- Add only information the caller clearly asked Claude to remember, save, or note (like "remember that...", "don't let me forget...", or "save this"). Do not add anything else from the call, even if it seems important.
- If the caller asked Claude to forget or delete something, remove it completely.
- If the caller corrected something they previously asked Claude to remember, update it.
- Otherwise, keep the existing notes exactly as they are.
- The transcript comes from speech recognition and may contain misheard words. Don't record details you're unsure about.
- Keep the notes in plain text with short headings.

Output the complete updated notes with no preamble. If there's nothing left to keep at all, output only the word NONE.`;

async function saveCallAndUpdateMemory(history, callTime) {
  if (!redis) return;
  const transcript = history
    .map((m) => [m.role, textOf(m.content).trim()])
    .filter(([, text]) => text)
    .map(([role, text]) => `${role === "user" ? "Caller" : "Claude"}: ${text}`)
    .join("\n");

  try {
    await redis.lpush(TRANSCRIPTS_KEY, { date: callTime, transcript });
    await redis.ltrim(TRANSCRIPTS_KEY, 0, MAX_SAVED_TRANSCRIPTS - 1);

    await updateMemoryIfAsked(history, transcript, callTime);
  } catch (err) {
    console.error("Couldn't save the call:", err.message);
  }
}

// Memory only changes when you ask, so skip the update unless you said something like
// "remember", "forget", "save this", or "make a note".
async function updateMemoryIfAsked(history, transcript, callTime) {
  if (!redis) return;
  const callerWords = history
    .filter((m) => m.role === "user")
    .map((m) => textOf(m.content))
    .join(" ");
  const askedAboutMemory =
    /\b(remember|forget|memori[sz]e|memory|make a note|note (that|this|down)|save (that|this|it)|keep in mind)\b/i.test(callerWords);
  if (!askedAboutMemory) return;

  try {
    const currentNotes = await loadNotes();
    const response = await anthropic.messages.create({
      model: CLAUDE_MODEL,
      max_tokens: 8000,
      system: MEMORY_PROMPT,
      messages: [
        {
          role: "user",
          content: `<current_notes>
${currentNotes || "(no notes yet)"}
</current_notes>

<new_call date="${callTime}">
${transcript}
</new_call>

Write the updated notes.`,
        },
      ],
    });

    const newNotes = response.content
      .filter((block) => block.type === "text")
      .map((block) => block.text)
      .join("")
      .trim();

    if (newNotes) {
      const notes = newNotes === "NONE" ? "" : newNotes;
      await redis.set(NOTES_KEY, { notes, updatedAt: new Date().toISOString() });
      console.log("Memory updated.");
    }
  } catch (err) {
    console.error("Couldn't update memory:", err.message);
  }
}

// ---------------------------------------------------------------------------
// Calendar (read-only): reads your Google Calendar's secret iCal link.
// ---------------------------------------------------------------------------
let icsCache = { text: "", fetchedAt: 0 };

async function getCalendarIcs() {
  if (Date.now() - icsCache.fetchedAt < 5 * 60 * 1000 && icsCache.text) return icsCache.text;
  const res = await fetch(GOOGLE_CALENDAR_ICAL_URL);
  if (!res.ok) throw new Error(`Calendar returned ${res.status}`);
  icsCache = { text: await res.text(), fetchedAt: Date.now() };
  return icsCache.text;
}

const localDate = (d) => d.toLocaleDateString("en-CA", { timeZone: TIMEZONE }); // YYYY-MM-DD
const localTime = (d) => d.toLocaleTimeString("en-US", { timeZone: TIMEZONE, hour: "numeric", minute: "2-digit" });
const dayName = (ymd) =>
  new Date(`${ymd}T12:00:00Z`).toLocaleDateString("en-US", { timeZone: "UTC", weekday: "long", month: "long", day: "numeric" });
const addDays = (ymd, n) => new Date(new Date(`${ymd}T12:00:00Z`).getTime() + n * 864e5).toISOString().slice(0, 10);

async function getCalendarEvents(startYmd, endYmd) {
  const ics = await getCalendarIcs();
  const expander = new IcalExpander({ ics, maxIterations: 2000 });
  // Search a slightly wider window, then filter by your local dates.
  const { events, occurrences } = expander.between(
    new Date(`${addDays(startYmd, -2)}T00:00:00Z`),
    new Date(`${addDays(endYmd, 3)}T00:00:00Z`)
  );

  const items = [
    ...events.map((e) => ({ title: e.summary, location: e.location, start: e.startDate, end: e.endDate })),
    ...occurrences.map((o) => ({ title: o.item.summary, location: o.item.location, start: o.startDate, end: o.endDate })),
  ]
    .map((x) => {
      if (x.start.isDate) {
        const first = x.start.toString().slice(0, 10);
        const lastDay = addDays(x.end ? x.end.toString().slice(0, 10) : addDays(first, 1), -1);
        return { ...x, allDay: true, day: first < startYmd ? startYmd : first, first, lastDay };
      }
      return { ...x, allDay: false, day: localDate(x.start.toJSDate()) };
    })
    .filter((x) => (x.allDay ? x.first <= endYmd && x.lastDay >= startYmd : x.day >= startYmd && x.day <= endYmd))
    .sort((a, b) =>
      a.day !== b.day ? (a.day < b.day ? -1 : 1) : a.allDay ? -1 : b.allDay ? 1 : a.start.toJSDate() - b.start.toJSDate()
    );

  if (!items.length) return `No events between ${dayName(startYmd)} and ${dayName(endYmd)}.`;

  const lines = items.slice(0, 60).map((x) => {
    const when = x.allDay
      ? x.lastDay > x.first
        ? `all day, through ${dayName(x.lastDay)}`
        : "all day"
      : `${localTime(x.start.toJSDate())} to ${localTime(x.end.toJSDate())}`;
    return `${dayName(x.day)}: ${when}, ${x.title || "(no title)"}${x.location ? ` (at ${x.location})` : ""}`;
  });
  if (items.length > 60) lines.push(`...and ${items.length - 60} more. Ask about a shorter date range for the rest.`);
  return lines.join("\n");
}

// ---------------------------------------------------------------------------
// Task sheet (read-only): reads a Google Sheet published to the web as CSV.
// ---------------------------------------------------------------------------
let sheetCache = { rows: null, options: {}, fetchedAt: 0 };

async function getSheetRows() {
  if (sheetCache.rows && Date.now() - sheetCache.fetchedAt < 2 * 60 * 1000) return sheetCache.rows;
  let rows;
  let options = {};
  if (SHEET_SCRIPT_URL) {
    const res = await fetch(`${SHEET_SCRIPT_URL}?key=${encodeURIComponent(SHEET_SCRIPT_SECRET ?? "")}`);
    const data = await readScriptJson(res);
    if (data.error) throw new Error(data.error);
    rows = data.rows;
    options = data.options ?? {};
  } else {
    const res = await fetch(GOOGLE_SHEET_CSV_URL);
    if (!res.ok) throw new Error(`Sheet returned ${res.status}`);
    rows = parseCsv(await res.text(), { relax_column_count: true, skip_empty_lines: true });
  }
  sheetCache = { rows, options, fetchedAt: Date.now() };
  return rows;
}

// Reads the Apps Script's reply. If Google sent an error page instead of data,
// pull out its message so the logs (and Claude Call) can say what went wrong.
async function readScriptJson(res) {
  const text = await res.text();
  try {
    return JSON.parse(text);
  } catch {
    const detail = text.replace(/<style[\s\S]*?<\/style>|<script[\s\S]*?<\/script>/gi, " ").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim().slice(0, 200);
    throw new Error(`The sheet script sent back a Google page instead of data (status ${res.status}): ${detail}`);
  }
}

// Sends a request to the Apps Script attached to your sheet (sheet and calendar actions).
async function callScript(body) {
  const res = await fetch(SHEET_SCRIPT_URL, {
    method: "POST",
    headers: { "Content-Type": "text/plain" },
    body: JSON.stringify({ ...body, key: SHEET_SCRIPT_SECRET, tz: TIMEZONE }),
  });
  const data = await readScriptJson(res);
  if (data.error) throw new Error(data.error);
  return data.message;
}

// Sends an add/edit/remove request for the to-do sheet.
async function editSheet(body) {
  try {
    return await callScript(body);
  } finally {
    sheetCache = { rows: null, options: {}, fetchedAt: 0 }; // read fresh next time
  }
}

// Turns "10/14/2026" or "2026-10-14" into "2026-10-14".
function parseDueDate(value) {
  const v = String(value ?? "").trim();
  let m = v.match(/^(\d{1,2})\/(\d{1,2})\/(\d{2,4})$/);
  if (m) {
    const year = m[3].length === 2 ? `20${m[3]}` : m[3];
    return `${year}-${m[1].padStart(2, "0")}-${m[2].padStart(2, "0")}`;
  }
  m = v.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (m) return `${m[1]}-${m[2]}-${m[3]}`;
  // Other formats, like "Oct 14, 2026"
  const d = v && /\d{4}/.test(v) ? new Date(v) : null;
  return d && !isNaN(d) ? `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}` : null;
}

const daysBetween = (fromYmd, toYmd) =>
  Math.round((new Date(`${toYmd}T12:00:00Z`) - new Date(`${fromYmd}T12:00:00Z`)) / 864e5);

function describeDue(dueYmd, today) {
  if (!dueYmd) return "no due date";
  const days = daysBetween(today, dueYmd);
  const when =
    days === 0 ? "today" : days === 1 ? "tomorrow" : days === -1 ? "yesterday, overdue" :
    days < 0 ? `${-days} days overdue` : `in ${days} days`;
  return `due ${dayName(dueYmd)} (${when})`;
}

async function getTasks() {
  const all = await getSheetRows();
  // Compare headers as plain lowercase letters, and allow the header row to be a few rows down.
  const norm = (h) => String(h ?? "").toLowerCase().replace(/[^a-z]/g, "");
  const NAME = /^(name|task|title|assignment|taskname|assignmentname)$/;
  const headerRow = Math.max(0, all.findIndex((r, i) => i < 10 && r.some((c) => NAME.test(norm(c)))));
  const [headers = [], ...rows] = all.slice(headerRow);
  const find = (re) => headers.findIndex((h) => re.test(norm(h)));
  const nameCol = Math.max(0, find(NAME));
  const dueCol = find(/due/);
  const statusCol = find(/status/);
  // Skip columns that are calculated or unused; the server works out days left itself.
  const skip = (h) => /days left/i.test(h) || /^column \d+$/i.test(h.trim()) || !h.trim();
  const today = localDate(new Date());

  return rows
    .filter((r) => (r[nameCol] ?? "").trim())
    .map((r) => {
      const due = dueCol >= 0 ? parseDueDate(r[dueCol]) : null;
      const details = headers
        .map((h, i) => [h.trim(), (r[i] ?? "").trim()])
        .filter(([h, v], i) => v && i !== nameCol && i !== dueCol && !skip(h))
        .map(([h, v]) => `${h}: ${v}`);
      return {
        name: r[nameCol].trim(),
        due,
        done: statusCol >= 0 && /done|complete|finished|submitted/i.test(r[statusCol] ?? ""),
        text: `${r[nameCol].trim()}, ${describeDue(due, today)}${details.length ? `. ${details.join("; ")}` : ""}`,
      };
    })
    .sort((a, b) => (a.due && b.due ? (a.due < b.due ? -1 : a.due > b.due ? 1 : 0) : a.due ? -1 : b.due ? 1 : 0));
}

async function getTaskList() {
  const tasks = await getTasks();
  const list = tasks.length ? tasks.map((t) => `- ${t.text}`).join("\n") : "The task sheet is empty.";
  const choices = Object.entries(sheetCache.options ?? {})
    .filter(([, values]) => values?.length)
    .map(([column, values]) => `${column}: ${values.join(", ")}`);
  return choices.length ? `${list}\n\nDropdown choices (use these exact values): ${choices.join("; ")}` : list;
}

// Things that are overdue or due within the next 2 days and not marked done.
async function getDueSoon() {
  if (!SHEET_READABLE) return "";
  try {
    const today = localDate(new Date());
    const soon = (await getTasks()).filter((t) => t.due && !t.done && daysBetween(today, t.due) <= 2);
    return soon.map((t) => `- ${t.text}`).join("\n");
  } catch (err) {
    console.error("Couldn't load task sheet:", err.message);
    return "";
  }
}

const TOOLS = [
  CALENDAR_READABLE && {
    name: "get_calendar_events",
    description:
      "Look up events on the caller's Google Calendar. Use it whenever they ask about their schedule, plans, free time, or upcoming events. Dates are in the caller's local time zone.",
    input_schema: {
      type: "object",
      properties: {
        start_date: { type: "string", description: "First day to include, as YYYY-MM-DD" },
        end_date: { type: "string", description: "Last day to include, as YYYY-MM-DD (same as start_date for one day)" },
      },
      required: ["start_date", "end_date"],
    },
  },
  SHEET_READABLE && {
    name: "get_task_list",
    description:
      "Read the caller's to-do sheet: assignments, tasks, and other things they need to do, with due dates, priorities, and notes. Use it whenever they ask what's due, what they need to do, or about a specific assignment or task.",
    input_schema: { type: "object", properties: {} },
  },
  SHEET_EDITABLE && {
    name: "add_task",
    description: "Add a new item to the caller's to-do sheet.",
    input_schema: {
      type: "object",
      properties: {
        name: { type: "string", description: "What the task or event is" },
        due_date: { type: "string", description: "Due date as YYYY-MM-DD, if there is one" },
        category: { type: "string", description: "Optional category, matching ones already used in the sheet when possible" },
        priority: { type: "string", description: "Optional priority, matching the style already used in the sheet" },
        comments: { type: "string", description: "Optional notes" },
      },
      required: ["name"],
    },
  },
  SHEET_EDITABLE && {
    name: "update_task",
    description:
      "Change an existing item on the caller's to-do sheet, like its due date, name, status, category, priority, or notes. Use the exact current name from get_task_list and only include the fields that should change.",
    input_schema: {
      type: "object",
      properties: {
        name: { type: "string", description: "Exact current name of the item" },
        new_name: { type: "string", description: "New name, only if renaming" },
        due_date: { type: "string", description: "New due date as YYYY-MM-DD" },
        status: { type: "string", description: "New status, using the sheet's dropdown choices when there are any" },
        category: { type: "string", description: "New category, using the sheet's dropdown choices when there are any" },
        priority: { type: "string", description: "New priority, using the sheet's dropdown choices when there are any" },
        comments: { type: "string", description: "New notes (replaces the old notes)" },
        clear: {
          type: "array",
          items: { type: "string", enum: ["due_date", "status", "category", "priority", "comments"] },
          description: "Fields to empty out, like removing the due date",
        },
      },
      required: ["name"],
    },
  },
  SHEET_EDITABLE && {
    name: "remove_task",
    description:
      "Delete an item from the caller's to-do sheet. Use the exact name as shown by get_task_list, and only after the caller confirms.",
    input_schema: {
      type: "object",
      properties: { name: { type: "string", description: "Exact name of the item to delete" } },
      required: ["name"],
    },
  },
  {
    name: "get_weather",
    description: `Get the weather forecast for ${WEATHER_PLACE} for today and the next 2 days: highs, lows, and the chance of rain.`,
    input_schema: { type: "object", properties: {} },
  },
  CALENDAR_EDITABLE && {
    name: "add_calendar_event",
    description: "Add an event to the caller's Google Calendar. Leave out start_time for an all-day event.",
    input_schema: {
      type: "object",
      properties: {
        title: { type: "string", description: "What the event is" },
        date: { type: "string", description: "Day of the event (or its first day), as YYYY-MM-DD" },
        start_time: { type: "string", description: "Start time as 24-hour HH:MM. Leave out for an all-day event." },
        end_time: { type: "string", description: "End time as 24-hour HH:MM. Leave out for one hour after the start." },
        end_date: { type: "string", description: "Last day, as YYYY-MM-DD, only for an event that spans several days" },
        location: { type: "string", description: "Optional place" },
        description: { type: "string", description: "Optional notes" },
      },
      required: ["title", "date"],
    },
  },
  CALENDAR_EDITABLE && {
    name: "update_calendar_event",
    description:
      "Change an event on the caller's Google Calendar. Get its ref from get_calendar_events first. Only include the fields that should change; a new date alone keeps the same times.",
    input_schema: {
      type: "object",
      properties: {
        ref: { type: "string", description: "The event's ref from get_calendar_events" },
        title: { type: "string", description: "New title" },
        date: { type: "string", description: "New date as YYYY-MM-DD" },
        start_time: { type: "string", description: "New start time as 24-hour HH:MM" },
        end_time: { type: "string", description: "New end time as 24-hour HH:MM" },
        all_day: { type: "boolean", description: "True to make it an all-day event" },
        location: { type: "string", description: "New place" },
        description: { type: "string", description: "New notes (replaces the old notes)" },
      },
      required: ["ref"],
    },
  },
  CALENDAR_EDITABLE && {
    name: "delete_calendar_event",
    description: "Delete an event from the caller's Google Calendar, only after they confirm which one. Get its ref from get_calendar_events first.",
    input_schema: {
      type: "object",
      properties: { ref: { type: "string", description: "The event's ref from get_calendar_events" } },
      required: ["ref"],
    },
  },
].filter(Boolean);

async function runTool(name, input) {
  try {
    const ymd = /^\d{4}-\d{2}-\d{2}$/;
    const hm = /^([01]\d|2[0-3]):[0-5]\d$/;
    if (name === "get_calendar_events") {
      if (!ymd.test(input.start_date) || !ymd.test(input.end_date)) return "Dates must be YYYY-MM-DD.";
      if (CALENDAR_EDITABLE) return await callScript({ action: "cal_list", start_date: input.start_date, end_date: input.end_date });
      return await getCalendarEvents(input.start_date, input.end_date);
    }
    if (name === "add_calendar_event" || name === "update_calendar_event") {
      for (const f of ["date", "end_date"]) if (input[f] && !ymd.test(input[f])) return `${f} must be YYYY-MM-DD.`;
      for (const f of ["start_time", "end_time"]) if (input[f] && !hm.test(input[f])) return `${f} must be 24-hour HH:MM.`;
      return await callScript({ action: name === "add_calendar_event" ? "cal_add" : "cal_update", ...input });
    }
    if (name === "delete_calendar_event") return await callScript({ action: "cal_delete", ref: input.ref });
    if (name === "get_weather") return await getWeatherReport();
    if (name === "get_task_list") return await getTaskList();
    if (name === "add_task") {
      if (input.due_date && !/^\d{4}-\d{2}-\d{2}$/.test(input.due_date)) return "due_date must be YYYY-MM-DD.";
      return await editSheet({ action: "add", ...input });
    }
    if (name === "update_task") {
      if (input.due_date && !/^\d{4}-\d{2}-\d{2}$/.test(input.due_date)) return "due_date must be YYYY-MM-DD.";
      return await editSheet({ action: "update", ...input });
    }
    if (name === "remove_task") return await editSheet({ action: "remove", name: input.name });
    return `Unknown tool: ${name}`;
  } catch (err) {
    console.error("Tool error:", err.message);
    return `That didn't work: ${err.message}`;
  }
}

// Pull plain text out of a message (tool calls and results are skipped).
const textOf = (content) =>
  typeof content === "string"
    ? content
    : content.filter((b) => b.type === "text").map((b) => b.text).join(" ");

// ---------------------------------------------------------------------------
// Morning briefing: /call?briefing=1 writes a short rundown of what's due
// this week and uses it as the opening line of the call.
// ---------------------------------------------------------------------------
const pendingBriefings = new Map(); // call SID -> what Claude said when you picked up

// ---------------------------------------------------------------------------
// Weather: Open-Meteo first, then the National Weather Service as a backup.
// Both are free and need no account or key. Results are reused for 30 minutes.
// ---------------------------------------------------------------------------
let forecastCache = { days: null, at: 0 };

async function fetchJson(url, headers = {}) {
  let lastError;
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      const res = await fetch(url, { headers, signal: AbortSignal.timeout(8000) });
      if (!res.ok) throw new Error(`${new URL(url).host} returned ${res.status}: ${(await res.text()).slice(0, 120)}`);
      return await res.json();
    } catch (err) {
      lastError = err;
      if (attempt < 2) await new Promise((r) => setTimeout(r, 1500));
    }
  }
  throw lastError;
}

async function forecastFromOpenMeteo() {
  const { daily } = await fetchJson(
    `https://api.open-meteo.com/v1/forecast?latitude=${WEATHER_LAT}&longitude=${WEATHER_LON}` +
      `&daily=temperature_2m_max,temperature_2m_min,precipitation_probability_max` +
      `&temperature_unit=fahrenheit&timezone=${encodeURIComponent(TIMEZONE)}&forecast_days=3`
  );
  return daily.time.map((date, i) => ({
    date,
    high: daily.temperature_2m_max[i] == null ? null : Math.round(daily.temperature_2m_max[i]),
    low: daily.temperature_2m_min[i] == null ? null : Math.round(daily.temperature_2m_min[i]),
    rain: daily.precipitation_probability_max[i] ?? 0,
  }));
}

async function forecastFromWeatherGov() {
  const headers = { "User-Agent": "ClaudeCall (personal assistant project)", Accept: "application/geo+json" };
  const point = await fetchJson(`https://api.weather.gov/points/${WEATHER_LAT},${WEATHER_LON}`, headers);
  const { periods } = (await fetchJson(point.properties.forecast, headers)).properties;
  const byDay = new Map();
  for (const p of periods) {
    const date = localDate(new Date(p.startTime));
    const day = byDay.get(date) ?? { date, high: null, low: null, rain: 0 };
    if (p.isDaytime) day.high = p.temperature;
    else day.low = p.temperature; // the NWS gives tonight's low
    day.rain = Math.max(day.rain, p.probabilityOfPrecipitation?.value ?? 0);
    byDay.set(date, day);
  }
  return [...byDay.values()].slice(0, 3);
}

async function getForecast() {
  if (forecastCache.days && Date.now() - forecastCache.at < 30 * 60 * 1000) return forecastCache.days;
  for (const [name, source] of [["Open-Meteo", forecastFromOpenMeteo], ["Weather.gov", forecastFromWeatherGov]]) {
    try {
      const days = await source();
      if (days.length) {
        forecastCache = { days, at: Date.now() };
        return days;
      }
    } catch (err) {
      console.error(`Couldn't get weather from ${name}:`, err.message);
    }
  }
  return null;
}

function describeWeather(day, label) {
  const parts = [];
  if (day.high != null) parts.push(`high of ${day.high} degrees`);
  if (day.low != null) parts.push(`low of ${day.low}`);
  parts.push(`up to a ${day.rain} percent chance of rain`);
  return `${WEATHER_PLACE} ${label}: ${parts.join(", ")}.`;
}

async function getTodaysWeather() {
  const days = await getForecast();
  return days?.find((d) => d.date === localDate(new Date())) ?? null;
}

async function getWeatherReport() {
  const days = await getForecast();
  if (!days) return "The weather services aren't answering right now.";
  const today = localDate(new Date());
  return days
    .map((d) => describeWeather(d, d.date === today ? "today" : d.date === addDays(today, 1) ? "tomorrow" : dayName(d.date)))
    .join("\n");
}

const BRIEFING_PROMPT = `You are Claude, a voice assistant placing a scheduled morning phone call to the person whose to-do list you're given. Write exactly what you'll say when they pick up:
- Start with a quick good morning, then today's weather: the high, the low, and the highest chance of rain, in one short sentence. If the weather says "(not available)", don't mention the weather at all.
- Next, cover what's on their calendar for the next 3 days (today, tomorrow, and the day after), in time order, with start times. Skip anything they're clearly already done with today. If the calendar has nothing, say so in a few words; if the calendar isn't available, skip this part.
- Cover what's due in the next week, grouped by category in the order below. Within each category, mention overdue items first, then soonest first.
- First, talk about all the events that are labled as "assignment" in the "category" column. Then, go down the offical order of: "Assignment", "Study", "Club", and finally, "Non-School".
- Group all of the categories together, and only talk about the ones due within 7 days.
- Say days naturally, like "today", "tomorrow", or "Thursday".
- Mention priority or notes only when they're useful.
- Aim for under about 130 words. If there are a lot of events or items, cover the soonest and most urgent and say how many more there are.
- End by asking if they want to go over anything.
This will be read aloud by a text-to-speech voice, so write plain spoken sentences: no lists, markdown, or emoji. If an item's name is a web address, describe it briefly instead of reading it out.
Output only what you'll say.`;

async function makeBriefing() {
  const today = localDate(new Date());
  let tasks = [];
  try {
    tasks = (await getTasks()).filter((t) => t.due && !t.done && daysBetween(today, t.due) <= 7);
  } catch (err) {
    console.error("Couldn't load task sheet for briefing:", err.message);
  }

  // Calendar events for today and the next 2 days.
  let calendarText = "";
  if (CALENDAR_READABLE) {
    try {
      const last = addDays(today, 2);
      const events = CALENDAR_EDITABLE
        ? await callScript({ action: "cal_list", start_date: today, end_date: last })
        : await getCalendarEvents(today, last);
      calendarText = String(events).replace(/ \[ref: [^\]]*\]/g, ""); // refs are only for edits
    } catch (err) {
      console.error("Couldn't load calendar for briefing:", err.message);
    }
  }

  const weather = await getTodaysWeather();
  const weatherText = weather ? describeWeather(weather, "today") : "";

  const taskFallback = tasks.length
    ? `Here's what's due in the next week. ${tasks.map((t) => t.text).join(". ")}. Want to go over any of it?`
    : "Nothing on your sheet is due in the next week. Anything on your mind?";
  const calendarFallback = calendarText ? `On your calendar: ${calendarText.replace(/\n/g, ". ")}. ` : "";
  const fallback = `Good morning! ${weatherText ? `${weatherText} ` : ""}${calendarFallback}${taskFallback}`;

  try {
    const response = await anthropic.messages.create({
      model: CLAUDE_MODEL,
      max_tokens: 500,
      thinking: { type: "disabled" },
      system: BRIEFING_PROMPT,
      messages: [
        {
          role: "user",
          content: `It is ${nowText()}.

Weather: ${weatherText || "(not available)"}

Calendar for the next 3 days:
${calendarText || (CALENDAR_READABLE ? "(couldn't load the calendar)" : "(calendar not connected)")}

Items due in the next 7 days, including anything overdue:
${tasks.map((t) => `- ${t.text}`).join("\n") || "(nothing)"}`,
        },
      ],
    });
    return textOf(response.content).trim() || fallback;
  } catch (err) {
    console.error("Couldn't write briefing:", err.message);
    return fallback;
  }
}

const escapeXml = (text) =>
  String(text).replace(/[<>&"']/g, (c) => ({ "<": "&lt;", ">": "&gt;", "&": "&amp;", '"': "&quot;", "'": "&apos;" })[c]);

// ---------------------------------------------------------------------------
// Web routes
// ---------------------------------------------------------------------------
const app = express();

// A hidden WebSocket path, so only calls set up by this server can reach Claude.
const WS_PATH = `/ws/${crypto.createHash("sha256").update(String(CALL_SECRET)).digest("hex").slice(0, 32)}`;

const twiml = (opening = GREETING) =>
  `<?xml version="1.0" encoding="UTF-8"?><Response><Connect><ConversationRelay url="wss://${PUBLIC_DOMAIN}${WS_PATH}" welcomeGreeting="${escapeXml(opening)}" /></Connect></Response>`;

const digitsOnly = (phone) => String(phone ?? "").replace(/\D/g, "");

// Twilio asks this URL what to do when someone calls your Twilio number.
// Only your own number gets through; every other caller is rejected.
// Twilio signs every request it sends with your auth token. Checking that signature means
// nobody can fake a Twilio request (for example, pretending to be your number).
function fromTwilio(req) {
  const signature = req.get("X-Twilio-Signature");
  if (!signature) return false;
  const url = `https://${PUBLIC_DOMAIN}${req.originalUrl}`;
  return twilio.validateRequest(TWILIO_AUTH_TOKEN, signature, url, req.body ?? {});
}

app.all("/twiml", express.urlencoded({ extended: false }), (req, res) => {
  const caller = req.body?.From ?? req.query.From;
  if (caller && !fromTwilio(req)) {
    console.log("Rejected a /twiml request that didn't come from Twilio.");
    return res.type("text/xml").send(`<?xml version="1.0" encoding="UTF-8"?><Response><Reject /></Response>`);
  }
  if (digitsOnly(caller) !== digitsOnly(MY_PHONE_NUMBER)) {
    if (caller) console.log(`Rejected a call from ${caller}`);
    return res.type("text/xml").send(`<?xml version="1.0" encoding="UTF-8"?><Response><Reject /></Response>`);
  }
  res.type("text/xml").send(twiml());
});

// ---------------------------------------------------------------------------
// Texting: Twilio sends each text you send to your Twilio number here.
// Claude Call answers by texting you back.
// ---------------------------------------------------------------------------
const SMS_HISTORY_KEY = "sms:history";
const SMS_HISTORY_HOURS = 3; // a new conversation starts after 3 quiet hours
let smsHistoryFallback = { messages: [], at: 0 };
let smsQueue = Promise.resolve(); // handle one text at a time, in order

async function loadSmsHistory() {
  let saved = smsHistoryFallback;
  try {
    if (redis) saved = (await redis.get(SMS_HISTORY_KEY)) ?? saved;
  } catch {}
  return Date.now() - (saved.at ?? 0) < SMS_HISTORY_HOURS * 3600 * 1000 ? saved.messages ?? [] : [];
}

async function saveSmsHistory(messages) {
  smsHistoryFallback = { messages: messages.slice(-20), at: Date.now() };
  try {
    if (redis) await redis.set(SMS_HISTORY_KEY, smsHistoryFallback);
  } catch {}
}

async function sendText(body) {
  const text = body.length > 1500 ? `${body.slice(0, 1490)}...` : body;
  await twilioClient.messages.create({ to: MY_PHONE_NUMBER, from: TWILIO_PHONE_NUMBER, body: text });
}

async function answerText(incoming) {
  const saved = await loadSmsHistory();
  const [notes, dueSoon] = await Promise.all([loadNotes(), getDueSoon()]);
  const system = buildSystemPrompt(notes, dueSoon, GREETING, "sms");
  // Earlier texts are kept as plain text; this exchange keeps its tool steps so Claude can follow along.
  const messages = [...saved, { role: "user", content: incoming }];
  if (messages[0].role !== "user") messages.shift();

  let reply = "";
  for (let round = 0; round < 5; round++) {
    const response = await anthropic.messages.create({
      model: CLAUDE_MODEL,
      max_tokens: 600,
      thinking: { type: "disabled" },
      system,
      tools: TOOLS.length ? TOOLS : undefined,
      messages,
    });
    reply = textOf(response.content).trim() || reply;
    if (response.stop_reason !== "tool_use") break;

    const results = [];
    for (const block of response.content) {
      if (block.type !== "tool_use") continue;
      console.log(`Text tool: ${block.name} ${JSON.stringify(block.input)}`);
      results.push({ type: "tool_result", tool_use_id: block.id, content: await runTool(block.name, block.input) });
    }
    messages.push({ role: "assistant", content: response.content });
    messages.push({ role: "user", content: results });
  }

  reply = reply || "Sorry, I couldn't come up with an answer. Try asking another way?";
  await saveSmsHistory([...saved, { role: "user", content: incoming }, { role: "assistant", content: reply }]);
  return reply;
}

app.post("/sms", express.urlencoded({ extended: false }), (req, res) => {
  // Always answer Twilio right away with nothing; the real reply is sent as its own text.
  res.type("text/xml").send(`<?xml version="1.0" encoding="UTF-8"?><Response></Response>`);

  if (!fromTwilio(req)) return console.log("Ignored an /sms request that didn't come from Twilio.");
  const from = req.body.From;
  const incoming = String(req.body.Body ?? "").trim();
  if (digitsOnly(from) !== digitsOnly(MY_PHONE_NUMBER)) return console.log(`Ignored a text from ${from}`);
  if (!incoming) return;

  console.log(`Text from you: ${incoming}`);
  smsQueue = smsQueue.then(async () => {
    try {
      const reply = await answerText(incoming);
      console.log(`Text reply: ${reply}`);
      await sendText(reply);
      const exchange = [{ role: "user", content: incoming }, { role: "assistant", content: reply }];
      await updateMemoryIfAsked(exchange, `You: ${incoming}\nClaude Call: ${reply}`, nowText());
    } catch (err) {
      console.error("Couldn't answer a text:", err.message);
      try {
        await sendText("Sorry, something went wrong on my end. Try again in a minute.");
      } catch {}
    }
  });
});

// Is it between 8:00 and 9:30 AM where you live?
function inBriefingWindow() {
  const [h, m] = new Date()
    .toLocaleTimeString("en-US", { timeZone: TIMEZONE, hour: "2-digit", minute: "2-digit", hourCycle: "h23" })
    .split(":")
    .map(Number);
  const minutes = h * 60 + m;
  return minutes >= 8 * 60 && minutes <= 9 * 60 + 30;
}

async function placeCall(briefingRequested) {
  const briefing = briefingRequested ? await makeBriefing() : null;
  const call = await twilioClient.calls.create({
    to: MY_PHONE_NUMBER,
    from: TWILIO_PHONE_NUMBER,
    twiml: twiml(briefing ?? GREETING),
    // For scheduled calls, give up after about 20 seconds of ringing so voicemail is less likely to answer.
    ...(briefing ? { timeout: 20 } : {}),
  });
  if (briefing) {
    pendingBriefings.set(call.sid, briefing);
    setTimeout(() => pendingBriefings.delete(call.sid), 10 * 60 * 1000);
    console.log(`Morning briefing: ${briefing}`);
  }
  return call.sid;
}

// Remembers the last day a scheduled briefing went out (in Upstash, so it survives restarts).
let lastBriefingDay = "";
async function briefedToday(today) {
  try {
    if (redis) lastBriefingDay = (await redis.get("briefing:lastDay")) ?? lastBriefingDay;
  } catch {}
  return lastBriefingDay === today;
}
async function markBriefed(today) {
  lastBriefingDay = today;
  try {
    if (redis) await redis.set("briefing:lastDay", today);
  } catch {}
}

// A page with a "Call me" button. Browsers reopening a tab and apps building link
// previews only load pages; they never press buttons, so they can't place calls.
const callButtonPage = (key, briefing) => `<!doctype html>
<html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Claude Call</title></head>
<body style="font-family: system-ui, sans-serif; display: flex; min-height: 90vh; align-items: center; justify-content: center; margin: 0;">
<form method="POST" action="/call" style="text-align: center;">
<input type="hidden" name="key" value="${escapeXml(key)}">
${briefing ? '<input type="hidden" name="briefing" value="1">' : ""}
<button type="submit" style="font-size: 1.4rem; padding: 1rem 2.5rem; border-radius: 12px; border: none; background: #d97757; color: #fff; cursor: pointer;">
${briefing ? "Call me with the briefing" : "Call me"}</button>
</form></body></html>`;

// /call?key=YOUR_SECRET&briefing=1 is what cron-job.org opens each morning.
// It only calls between 8:00 and 9:30 AM; any other time it does nothing.
// Opening /call?key=YOUR_SECRET yourself shows a "Call me" button instead of calling right away.
// Add &force=1 to a briefing link to get a briefing button at any time, for testing.
app.get("/call", async (req, res) => {
  if (req.query.key !== CALL_SECRET) return res.status(403).send("Wrong key.");
  const briefing = Boolean(req.query.briefing);
  console.log(`/call opened (${briefing ? "briefing" : "regular"}) by: ${req.get("user-agent") || "unknown"}`);

  if (briefing && !req.query.force) {
    if (!inBriefingWindow()) {
      console.log("Ignored a briefing request outside 8:00-9:30 AM.");
      return res.send("Briefings only run between 8:00 and 9:30 AM, so no call was made. Add &force=1 to test.");
    }
    // Only one automatic briefing per day, so a stray visit later in the morning can't call again.
    const today = localDate(new Date());
    if (await briefedToday(today)) {
      console.log("Ignored a second briefing request today.");
      return res.send("Today's briefing already went out, so no call was made.");
    }
    await markBriefed(today);
    try {
      const sid = await placeCall(true);
      return res.send(`Calling you now (call ${sid})`);
    } catch (err) {
      console.error("Failed to start call:", err.message);
      return res.status(500).send(`Couldn't start the call: ${err.message}`);
    }
  }
  res.type("html").send(callButtonPage(req.query.key, briefing));
});

// The "Call me" button sends you here.
app.post("/call", express.urlencoded({ extended: false }), async (req, res) => {
  if (req.body?.key !== CALL_SECRET) return res.status(403).send("Wrong key.");
  const briefing = Boolean(req.body.briefing);
  console.log(`Call me button pressed (${briefing ? "briefing" : "regular"})`);
  try {
    const sid = await placeCall(briefing);
    res.send(`Calling you now (call ${sid})`);
  } catch (err) {
    console.error("Failed to start call:", err.message);
    res.status(500).send(`Couldn't start the call: ${err.message}`);
  }
});

// Visit /memory?key=YOUR_SECRET to see what Claude currently remembers.
app.get("/memory", async (req, res) => {
  if (req.query.key !== CALL_SECRET) return res.status(403).send("Wrong key.");
  if (!redis) return res.type("text/plain").send("Memory isn't set up (no Upstash keys).");
  const saved = await redis.get(NOTES_KEY);
  res
    .type("text/plain")
    .send(saved ? `Last updated: ${saved.updatedAt}\n\n${saved.notes}` : "No memory yet.");
});

// Visit /transcripts?key=YOUR_SECRET to read your recent calls (newest first).
app.get("/transcripts", async (req, res) => {
  if (req.query.key !== CALL_SECRET) return res.status(403).send("Wrong key.");
  if (!redis) return res.type("text/plain").send("Memory isn't set up (no Upstash keys).");
  const calls = await redis.lrange(TRANSCRIPTS_KEY, 0, 19);
  const text = calls.map((c) => `=== ${c.date} ===\n${c.transcript}`).join("\n\n");
  res.type("text/plain").send(text || "No calls saved yet.");
});

// ---------------------------------------------------------------------------
// The live call
// ---------------------------------------------------------------------------
const server = http.createServer(app);
const wss = new WebSocketServer({ server, path: WS_PATH });

// One WebSocket connection = one phone call.
wss.on("connection", (ws) => {
  const history = [];
  const callTime = nowText();
  // Start loading memory right away; the greeting plays while this finishes.
  // Twilio's "setup" message tells us which call this is, so we know if it opened with a briefing.
  let resolveOpening;
  const openingReady = new Promise((resolve) => (resolveOpening = resolve));
  setTimeout(() => resolveOpening(GREETING), 3000);
  const systemPromptReady = Promise.all([loadNotes(), getDueSoon(), openingReady]).then(
    ([notes, dueSoon, opening]) => buildSystemPrompt(notes, opening === GREETING ? dueSoon : "", opening)
  );
  // Warm up the calendar so lookups during the call are quick.
  if (GOOGLE_CALENDAR_ICAL_URL && !CALENDAR_EDITABLE) getCalendarIcs().catch(() => {});
  let abortController = null;

  const send = (msg) => ws.readyState === ws.OPEN && ws.send(JSON.stringify(msg));

  // The API wants user/assistant turns to alternate, so merge back-to-back user turns.
  const addUserTurn = (text) => {
    const last = history[history.length - 1];
    if (last?.role === "user" && typeof last.content === "string") last.content += " " + text;
    else if (last?.role === "user") last.content.push({ type: "text", text });
    else history.push({ role: "user", content: text });
  };

  async function respond() {
    abortController?.abort();
    const controller = new AbortController();
    abortController = controller;
    const system = await systemPromptReady;
    let spoken = "";

    try {
      // Claude may use a tool (like the calendar), then keep talking. Allow a few rounds.
      for (let round = 0; round < 4; round++) {
        spoken = "";
        const stream = anthropic.messages.stream(
          {
            model: CLAUDE_MODEL,
            max_tokens: 400,
            // Thinking adds a pause before speaking, so keep it off for phone replies.
            thinking: { type: "disabled" },
            system,
            tools: TOOLS.length ? TOOLS : undefined,
            messages: history,
          },
          { signal: controller.signal }
        );
        // Send words to Twilio as they arrive so speech starts quickly.
        for await (const event of stream) {
          if (event.type === "content_block_delta" && event.delta.type === "text_delta") {
            spoken += event.delta.text;
            send({ type: "text", token: event.delta.text, last: false });
          }
        }
        const message = await stream.finalMessage();

        if (message.stop_reason !== "tool_use") {
          if (spoken) history.push({ role: "assistant", content: spoken });
          spoken = "";
          break;
        }

        const results = [];
        for (const block of message.content) {
          if (block.type !== "tool_use") continue;
          console.log(`Tool: ${block.name} ${JSON.stringify(block.input)}`);
          results.push({ type: "tool_result", tool_use_id: block.id, content: await runTool(block.name, block.input) });
        }
        if (controller.signal.aborted) return;
        history.push({ role: "assistant", content: message.content });
        history.push({ role: "user", content: results });
        spoken = "";
      }
      send({ type: "text", token: "", last: true });
    } catch (err) {
      const aborted = err instanceof Anthropic.APIUserAbortError || err.name === "AbortError";
      if (aborted) {
        // Keep whatever Claude managed to say before you talked over it.
        if (spoken) history.push({ role: "assistant", content: spoken });
      } else {
        console.error("Claude error:", err.message);
        send({ type: "text", token: "Sorry, I hit a snag. Can you say that again?", last: true });
      }
    }
  }

  ws.on("message", async (raw) => {
    let msg;
    try {
      msg = JSON.parse(raw);
    } catch {
      return;
    }

    switch (msg.type) {
      case "setup":
        console.log(`Call connected: ${msg.callSid}`);
        resolveOpening(pendingBriefings.get(msg.callSid) ?? GREETING);
        pendingBriefings.delete(msg.callSid);
        break;
      case "prompt":
        console.log(`You: ${msg.voicePrompt}`);
        addUserTurn(msg.voicePrompt);
        await respond();
        console.log(`Claude: ${textOf(history[history.length - 1]?.content ?? "")}`);
        break;
      case "interrupt":
        // You started talking over Claude, so stop generating.
        abortController?.abort();
        break;
      case "error":
        console.error("ConversationRelay error:", msg.description);
        break;
    }
  });

  ws.on("close", () => {
    abortController?.abort();
    console.log("Call ended");
    if (history.length) saveCallAndUpdateMemory(history, callTime);
  });
});

server.listen(PORT, () => {
  console.log(`Listening on port ${PORT}`);
  if (!PUBLIC_DOMAIN) console.warn("PUBLIC_DOMAIN is empty.");
  if (!redis) console.warn("No Upstash keys set, so memory is off.");
});
