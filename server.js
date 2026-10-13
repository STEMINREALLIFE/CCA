import "dotenv/config";
import http from "node:http";
import crypto from "node:crypto";
import express from "express";
import { WebSocketServer } from "ws";
import twilio from "twilio";
import Anthropic from "@anthropic-ai/sdk";
import { Redis } from "@upstash/redis";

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
  TIMEZONE = "America/Chicago",
  CLAUDE_MODEL = "claude-haiku-5-5",
  PORT = 8080,
} = process.env;

const GREETING = "Hey, it's Claude. What's up?";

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

function buildSystemPrompt(notes) {
  const memorySection = notes
    ? `You talk with this person regularly. Here are your notes from past calls:
<memory>
${notes}
</memory>
Use these naturally, the way a friend remembers things. Don't recite them or mention that you have notes unless they ask what you remember.`
    : `You don't have any notes from past calls yet, so treat this as your first conversation.`;

  return `You are Claude, talking with someone over a phone call.
Everything you write will be read aloud by a text-to-speech voice, so:
- Keep replies short and conversational, usually one to three sentences.
- Never use markdown, bullet points, emoji, or symbols that sound odd when spoken.
- Write numbers and abbreviations the way you'd say them out loud.
- If you didn't catch something, just ask them to repeat it.
You already opened the call by saying: "${GREETING}"
It is currently ${nowText()}.

${memorySection}
Your notes are updated automatically after each call. If they ask you to remember or forget something, you can tell them you will.`;
}

const MEMORY_PROMPT = `You maintain the long-term memory notes for Claude, a voice assistant that talks with one person over phone calls. You'll receive the current notes and the transcript of the newest call. Write the complete updated notes.

What to keep:
- Facts about the person and their life, and people they mention (with how they're related).
- Ongoing projects, plans, goals, and upcoming events, with dates when time matters.
- How they like Claude to talk with them.
- Anything they explicitly asked Claude to remember.
- Open threads worth following up on next time.

How to update:
- Merge new information in. Fix or remove anything the new call shows is outdated or wrong.
- If they asked Claude to forget something, remove it completely.
- Keep a "Recent calls" section with a one or two sentence dated summary per call. Keep only the 10 most recent; before dropping an old one, move anything important from it into the main notes.
- The transcript comes from speech recognition and may contain misheard words. Don't record details you're unsure about.
- Keep the notes under about 800 words, in plain text with short headings.

Output only the notes, with no preamble.`;

async function saveCallAndUpdateMemory(history, callTime) {
  if (!redis) return;
  const transcript = history
    .map((m) => `${m.role === "user" ? "Caller" : "Claude"}: ${m.content}`)
    .join("\n");

  try {
    await redis.lpush(TRANSCRIPTS_KEY, { date: callTime, transcript });
    await redis.ltrim(TRANSCRIPTS_KEY, 0, MAX_SAVED_TRANSCRIPTS - 1);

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
      await redis.set(NOTES_KEY, { notes: newNotes, updatedAt: new Date().toISOString() });
      console.log("Memory updated.");
    }
  } catch (err) {
    console.error("Couldn't update memory:", err.message);
  }
}

// ---------------------------------------------------------------------------
// Web routes
// ---------------------------------------------------------------------------
const app = express();

// A hidden WebSocket path, so only calls set up by this server can reach Claude.
const WS_PATH = `/ws/${crypto.createHash("sha256").update(String(CALL_SECRET)).digest("hex").slice(0, 32)}`;

const twiml = () =>
  `<?xml version="1.0" encoding="UTF-8"?><Response><Connect><ConversationRelay url="wss://${PUBLIC_DOMAIN}${WS_PATH}" welcomeGreeting="${GREETING}" /></Connect></Response>`;

const digitsOnly = (phone) => String(phone ?? "").replace(/\D/g, "");

// Twilio asks this URL what to do when someone calls your Twilio number.
// Only your own number gets through; every other caller is rejected.
app.all("/twiml", express.urlencoded({ extended: false }), (req, res) => {
  const caller = req.body?.From ?? req.query.From;
  if (digitsOnly(caller) !== digitsOnly(MY_PHONE_NUMBER)) {
    if (caller) console.log(`Rejected a call from ${caller}`);
    return res.type("text/xml").send(`<?xml version="1.0" encoding="UTF-8"?><Response><Reject /></Response>`);
  }
  res.type("text/xml").send(twiml());
});

// Visit /call?key=YOUR_SECRET to make Claude call your phone.
app.get("/call", async (req, res) => {
  if (req.query.key !== CALL_SECRET) return res.status(403).send("Wrong key.");
  try {
    const call = await twilioClient.calls.create({
      to: MY_PHONE_NUMBER,
      from: TWILIO_PHONE_NUMBER,
      twiml: twiml(),
    });
    res.send(`Calling you now (call ${call.sid})`);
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
  const systemPromptReady = loadNotes().then(buildSystemPrompt);
  let abortController = null;

  const send = (msg) => ws.readyState === ws.OPEN && ws.send(JSON.stringify(msg));

  // The API wants user/assistant turns to alternate, so merge back-to-back user turns.
  const addUserTurn = (text) => {
    const last = history[history.length - 1];
    if (last?.role === "user") last.content += " " + text;
    else history.push({ role: "user", content: text });
  };

  async function respond() {
    abortController?.abort();
    abortController = new AbortController();
    let reply = "";

    try {
      const stream = anthropic.messages.stream(
        {
          model: CLAUDE_MODEL,
          max_tokens: 300,
          // Thinking adds a pause before speaking, so keep it off for phone replies.
          thinking: { type: "disabled" },
          system: await systemPromptReady,
          messages: history,
        },
        { signal: abortController.signal }
      );
      // Send words to Twilio as they arrive so speech starts quickly.
      for await (const event of stream) {
        if (event.type === "content_block_delta" && event.delta.type === "text_delta") {
          reply += event.delta.text;
          send({ type: "text", token: event.delta.text, last: false });
        }
      }
      send({ type: "text", token: "", last: true });
    } catch (err) {
      const aborted = err instanceof Anthropic.APIUserAbortError || err.name === "AbortError";
      if (!aborted) {
        console.error("Claude error:", err.message);
        send({ type: "text", token: "Sorry, I hit a snag. Can you say that again?", last: true });
      }
    }

    if (reply) history.push({ role: "assistant", content: reply });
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
        break;
      case "prompt":
        console.log(`You: ${msg.voicePrompt}`);
        addUserTurn(msg.voicePrompt);
        await respond();
        console.log(`Claude: ${history[history.length - 1]?.content}`);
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
