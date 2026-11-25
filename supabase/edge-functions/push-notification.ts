// push-notification: sends every new row in public.notifications to the user's phones.
// Called by the database webhook on notifications INSERT (header x-database-secret).
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import "jsr:@supabase/functions-js/edge-runtime.d.ts";

const DATABASE_SECRET = Deno.env.get("DATABASE_SECRET");

// Service role: user_push_tokens can't be read by the app, only by this function
const supabase = createClient(
  Deno.env.get("SUPABASE_URL")!,
  Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,
);

// Constant-time comparison so the secret can't be guessed from response timing
const safeEqual = (a: string, b: string) => {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
};

export default {
  async fetch(req: Request) {
    const provided = req.headers.get("x-database-secret");
    if (
      !DATABASE_SECRET ||
      !provided ||
      !safeEqual(provided, DATABASE_SECRET)
    ) {
      return new Response("Unauthorized", { status: 401 });
    }

    try {
      const payload = await req.json();
      if (payload.type !== "INSERT" || payload.table !== "notifications") {
        return new Response("Ignored", { status: 200 });
      }

      const notification = payload.record;

      const { data: tokens, error } = await supabase
        .from("user_push_tokens")
        .select("expo_push_token")
        .eq("user_id", notification.user_id);

      if (error) throw error;
      if (!tokens?.length) {
        console.log(`No push tokens for user ${notification.user_id}`);
        return new Response("No devices", { status: 200 });
      }

      // One message per phone; Expo delivers through Apple (APNs) and Google (FCM)
      const res = await fetch("https://exp.host/--/api/v2/push/send", {
        method: "POST",
        headers: {
          Accept: "application/json",
          "Content-Type": "application/json",
        },
        body: JSON.stringify(
          tokens.map((t) => ({
            to: t.expo_push_token,
            sound: "default",
            title: notification.title,
            body: notification.body,
            data: {
              route: notification.route,
              notificationId: notification.id,
            },
          })),
        ),
      });

      console.log("Expo push response:", JSON.stringify(await res.json()));
      return new Response("Sent", { status: 200 });
    } catch (error: any) {
      console.error("push-notification error:", error.message);
      return new Response(`Error: ${error.message}`, { status: 500 });
    }
  },
};
