import "dotenv/config";
import http from "node:http";
import express from "express";
import { WebSocketServer } from "ws";
import twilio from "twilio";
import Anthropic from "@anthropic-ai/sdk";

const {
  ANTHROPIC_API_KEY,
  TWILIO_ACCOUNT_SID,
  TWILIO_AUTH_TOKEN,
  TWILIO_PHONE_NUMBER,
  MY_PHONE_NUMBER,
  PUBLIC_DOMAIN,
  CALL_SECRET,
  CLAUDE_MODEL = "claude-haiku-5-5",
  PORT = 8080,
} = process.env;

const GREETING = "Hey, it's Claude. What's up?";

const SYSTEM_PROMPT = `You are Claude, talking with someone over a phone call.
Everything you write will be read aloud by a text-to-speech voice, so:
- Keep replies short and conversational, usually one to three sentences.
- Never use markdown, bullet points, emoji, or symbols that sound odd when spoken.
- Write numbers and abbreviations the way you'd say them out loud.
- If you didn't catch something, just ask them to repeat it.
You already opened the call by saying: "${GREETING}"`;

const anthropic = new Anthropic({ apiKey: ANTHROPIC_API_KEY });
const twilioClient = twilio(TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN);

const app = express();

// Twilio asks this URL what to do when a call connects (outbound or inbound).
// We tell it: hand the call to ConversationRelay, which talks to our WebSocket.
app.all("/twiml", (req, res) => {
  res.type("text/xml").send(`<?xml version="1.0" encoding="UTF-8"?>
<Response>
  <Connect>
    <ConversationRelay url="wss://${PUBLIC_DOMAIN}/ws" welcomeGreeting="${GREETING}" />
  </Connect>
</Response>`);
});

// Visit /call?key=YOUR_SECRET in a browser to make Claude call your phone.
app.get("/call", async (req, res) => {
  if (req.query.key !== CALL_SECRET) return res.status(403).send("Wrong key.");
  try {
    const call = await twilioClient.calls.create({
      to: MY_PHONE_NUMBER,
      from: TWILIO_PHONE_NUMBER,
      twiml: `<Response><Connect><ConversationRelay url="wss://${PUBLIC_DOMAIN}/ws" welcomeGreeting="${GREETING}" /></Connect></Response>`,
    });
    res.send(`Calling you now (call ${call.sid})`);
  } catch (err) {
    console.error("Failed to start call:", err.message);
    res.status(500).send(`Couldn't start the call: ${err.message}`);
  }
});

const server = http.createServer(app);
const wss = new WebSocketServer({ server, path: "/ws" });

// One WebSocket connection = one phone call.
wss.on("connection", (ws) => {
  const history = [];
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
          // Thinking adds a pause before speaking and counts toward max_tokens,
          // so turn it off for snappy phone replies.
          thinking: { type: "disabled" },
          system: SYSTEM_PROMPT,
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
  });
});

server.listen(PORT, () => {
  console.log(`Listening on port ${PORT}`);
  if (!PUBLIC_DOMAIN) console.warn("PUBLIC_DOMAIN is empty. Start ngrok and put its domain in .env");
});
