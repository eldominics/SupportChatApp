// telegram-support: bridges the in-app support chat and a Telegram group with topics.
//
// Called by the DATABASE (header x-database-secret):
//   - support_sessions UPDATE to 'needs_admin' -> create a topic for the chat and post the
//     user's recent messages
//   - support_messages INSERT (role 'user')    -> relay follow-up messages to the topic
// Called by TELEGRAM (header X-Telegram-Bot-Api-Secret-Token):
//   - an agent replies in a topic -> save it in the chat and create a notification
//     (the notifications webhook then sends the push, see push-notification)
//   - an agent sends /close       -> close the chat and the topic
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import "jsr:@supabase/functions-js/edge-runtime.d.ts";

const TELEGRAM_BOT_TOKEN = Deno.env.get("TELEGRAM_BOT_TOKEN")!;
const TELEGRAM_GROUP_ID = Deno.env.get("TELEGRAM_GROUP_ID")!;
const DATABASE_SECRET = Deno.env.get("DATABASE_SECRET");
const TELEGRAM_WEBHOOK_SECRET = Deno.env.get("TELEGRAM_WEBHOOK_SECRET");

// Service role: bypasses RLS, so this function can write agent messages and notifications
const supabase = createClient(
  Deno.env.get("SUPABASE_URL")!,
  Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,
);

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------
const ok = (text: string) => new Response(text, { status: 200 });

// Constant-time comparison so a secret can't be guessed from response timing
const safeEqual = (a: string, b: string) => {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
};

const hasSecret = (
  req: Request,
  header: string,
  secret: string | undefined,
) => {
  const provided = req.headers.get(header);
  return !!secret && !!provided && safeEqual(provided, secret);
};

// Calls the Telegram Bot API
async function telegram(method: string, body: Record<string, unknown>) {
  const res = await fetch(
    `https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/${method}`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    },
  );
  const data = await res.json();
  if (!data.ok) console.error(`Telegram ${method} failed:`, data.description);
  return data;
}

// Plain text (no parse_mode), so user text with * or _ is never rejected
const postToTopic = (topicId: number, text: string) =>
  telegram("sendMessage", {
    chat_id: TELEGRAM_GROUP_ID,
    message_thread_id: topicId,
    text,
  });

// Adds a row to the user's in-app inbox; the notifications webhook turns it into a push
async function notify(userId: string, title: string, body: string) {
  const { error } = await supabase
    .from("notifications")
    .insert({ user_id: userId, title, body, route: "/support-chat" });
  if (error) console.error("Creating notification failed:", error.message);
}

// ---------------------------------------------------------------------------
// Database events (from the two database webhooks)
// ---------------------------------------------------------------------------
async function handleDatabaseEvent(payload: any) {
  // A chat was handed over to a human
  if (payload.type === "UPDATE" && payload.table === "support_sessions") {
    const chat = payload.record;
    const before = payload.old_record ?? {};
    if (chat.status !== "needs_admin" || before.status === "needs_admin")
      return ok("No handoff");

    let topicId: number | null = chat.telegram_topic_id;
    if (!topicId) {
      const topic = await telegram("createForumTopic", {
        chat_id: TELEGRAM_GROUP_ID,
        name: `Ticket ${chat.id.slice(0, 8)}`,
      });
      if (!topic.ok)
        return new Response("Could not create topic", { status: 500 });
      topicId = topic.result.message_thread_id;

      await supabase
        .from("support_sessions")
        .update({ telegram_topic_id: topicId })
        .eq("id", chat.id);
    }

    // Give the agent context: the user's last few messages
    const { data: recent } = await supabase
      .from("support_messages")
      .select("content")
      .eq("session_id", chat.id)
      .eq("role", "user")
      .order("created_at", { ascending: false })
      .limit(5);

    const history = (recent ?? [])
      .reverse()
      .map((m) => `• ${m.content}`)
      .join("\n");
    await postToTopic(
      topicId!,
      `New support request\n\n${history || "The user asked to speak to an agent."}\n\nReply in this topic to answer. Send /close when you're done.`,
    );
    return ok("Topic ready");
  }

  // A follow-up message from the user
  if (payload.type === "INSERT" && payload.table === "support_messages") {
    const message = payload.record;
    if (message.role !== "user") return ok("Not a user message");

    const { data: chat } = await supabase
      .from("support_sessions")
      .select("telegram_topic_id, status")
      .eq("id", message.session_id)
      .single();

    if (
      chat?.telegram_topic_id &&
      chat.status !== "resolved" &&
      chat.status !== "bot_active"
    ) {
      await postToTopic(chat.telegram_topic_id, `User: ${message.content}`);
    }
    return ok("Relayed");
  }

  return ok("Ignored database event");
}

// ---------------------------------------------------------------------------
// Telegram updates (an agent wrote in the group)
// ---------------------------------------------------------------------------
async function handleTelegramUpdate(update: any) {
  const message = update.message;
  if (!message || String(message.chat.id) !== TELEGRAM_GROUP_ID)
    return ok("Not our group");
  if (message.from?.is_bot || !message.text || !message.message_thread_id)
    return ok("Ignored");

  const topicId: number = message.message_thread_id;
  const { data: chat } = await supabase
    .from("support_sessions")
    .select("id, user_id, status")
    .eq("telegram_topic_id", topicId)
    .maybeSingle();

  if (!chat) return ok("No chat for this topic");
  const text: string = message.text.trim();

  // The agent closes the chat
  if (text.startsWith("/close")) {
    await supabase
      .from("support_sessions")
      .update({ status: "resolved", updated_at: new Date().toISOString() })
      .eq("id", chat.id);
    await supabase.from("support_messages").insert({
      session_id: chat.id,
      role: "bot",
      content:
        "This chat was closed by our team. Send a message any time to start a new one.",
    });
    await postToTopic(topicId, "Chat closed.");
    await telegram("closeForumTopic", {
      chat_id: TELEGRAM_GROUP_ID,
      message_thread_id: topicId,
    });
    await notify(
      chat.user_id,
      "Chat closed",
      "Your support chat was closed. Message us any time to start a new one.",
    );
    return ok("Closed");
  }

  // The agent replies
  await supabase
    .from("support_messages")
    .insert({ session_id: chat.id, role: "admin", content: text });
  if (chat.status !== "admin_active") {
    await supabase
      .from("support_sessions")
      .update({ status: "admin_active", updated_at: new Date().toISOString() })
      .eq("id", chat.id);
  }
  await notify(
    chat.user_id,
    "Support replied",
    text.length > 100 ? `${text.slice(0, 100)}…` : text,
  );
  return ok("Reply delivered");
}

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------
export default {
  async fetch(req: Request) {
    const fromDatabase = hasSecret(req, "x-database-secret", DATABASE_SECRET);
    const fromTelegram = hasSecret(
      req,
      "x-telegram-bot-api-secret-token",
      TELEGRAM_WEBHOOK_SECRET,
    );

    if (!fromDatabase && !fromTelegram) {
      return new Response("Unauthorized", { status: 401 });
    }

    try {
      const payload = await req.json();
      return fromDatabase
        ? await handleDatabaseEvent(payload)
        : await handleTelegramUpdate(payload);
    } catch (error: any) {
      console.error("telegram-support error:", error.message);
      return new Response(`Error: ${error.message}`, { status: 500 });
    }
  },
};
