import type { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";
import {
  describeDeliveryProblem,
  DeliveryRetryError,
  describeSmtpError,
  emailSenderName,
  emailAddressSchema,
  EmailInputError,
  EmailSendError,
  getAgentById,
  overallDeliveryState,
  retryDelivery,
  sendAgentEmail,
  type DeliveryStatus,
  type EmailDeps,
} from "@zorma/core";
import { body, type AppDeps } from "../app.ts";
import type { AuthVars } from "../auth.ts";

const VERIFY_TIMEOUT_MS = 5_000;

export function registerMailRoutes(api: Hono<AuthVars>, deps: AppDeps): void {
  const { sql, env } = deps;

  /** Host:Port aus SMTP_URL für die Anzeige (ohne Zugangsdaten). */
  const smtpHost = () => {
    try {
      return new URL(env.SMTP_URL).host;
    } catch {
      return env.SMTP_URL;
    }
  };

  // ---- Status des Mail-Dienstes ---------------------------------------------------------
  api.get("/mail/status", async (c) => {
    const base = {
      smtp: smtpHost(),
      hostname: env.MAIL_HOSTNAME || null,
      delivery: deps.mailDelivery?.status() ?? { enabled: false, lastSyncAt: null, error: null },
    };
    if (!deps.mailer) return c.json({ ...base, reachable: false, error: "Kein Mail-Dienst konfiguriert" });
    let timer: NodeJS.Timeout | undefined;
    try {
      await Promise.race([
        deps.mailer.verify(),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error("Zeitüberschreitung")), VERIFY_TIMEOUT_MS);
        }),
      ]);
      return c.json({ ...base, reachable: true, error: null });
    } catch (err) {
      return c.json({ ...base, reachable: false, error: describeSmtpError(err) });
    } finally {
      clearTimeout(timer);
    }
  });

  // ---- Test-Mail ------------------------------------------------------------------------
  api.post("/mail/test", async (c) => {
    const b = await body(c, z.object({ agentId: z.uuid(), to: emailAddressSchema }));
    if (!deps.mailer) throw new HTTPException(400, { message: "Kein Mail-Dienst konfiguriert" });
    const agent = await getAgentById(sql, b.agentId);
    if (!agent) throw new HTTPException(404, { message: "Agent nicht gefunden" });
    if (!agent.email) throw new HTTPException(400, { message: "Dieser Agent hat keine E-Mail-Adresse" });
    const mailDeps: EmailDeps = { sql, settings: deps.settings, mailer: deps.mailer };
    // Die Fußzeile hängt sendAgentEmail selbst an
    const text = "Hallo,\n\ndas ist eine Testnachricht aus dem Zorma-Dashboard. Wenn du sie lesen kannst, funktioniert der E-Mail-Versand.";
    try {
      const out = await sendAgentEmail(
        mailDeps,
        { id: agent.id, name: emailSenderName(agent), email: agent.email },
        { to: [b.to], cc: [], replyTo: null, subject: `Testnachricht von ${emailSenderName(agent)}`, body: text },
        { userId: c.get("me")?.id ?? null, conversationId: null, userEmail: null },
      );
      return c.json({ ok: true, id: out.id, messageId: out.messageId });
    } catch (err) {
      if (err instanceof EmailInputError) throw new HTTPException(400, { message: err.message });
      if (err instanceof EmailSendError) throw new HTTPException(502, { message: err.message });
      throw err;
    }
  });

  // ---- Protokoll --------------------------------------------------------------------------
  api.get("/emails", async (c) => {
    const q = z.object({
      agentId: z.uuid().optional(),
      limit: z.coerce.number().int().min(1).max(200).default(50),
    }).safeParse({ agentId: c.req.query("agentId") || undefined, limit: c.req.query("limit") || undefined });
    if (!q.success) throw new HTTPException(400, { message: z.prettifyError(q.error) });
    const { agentId, limit } = q.data;
    const rows = await sql<(EmailRow & { deliveries: DeliveryJson[] })[]>`
      select e.id, e.created_at, e.direction, e.status, e.error, e.agent_id, a.name as agent_name, e.user_id, u.display_name as user_name, e.reminder_id,
             e.from_address, e.to_addresses, e.cc_addresses, e.reply_to, e.subject, e.body_text, e.message_id,
             coalesce((
               select jsonb_agg(jsonb_build_object('recipient', d.recipient, 'status', d.status, 'dsn', d.dsn, 'detail', d.detail, 'relay', d.relay, 'updatedAt', d.updated_at) order by d.recipient)
               from email_deliveries d where d.email_id = e.id
             ), '[]'::jsonb) as deliveries
      from emails e
      left join agents a on a.id = e.agent_id
      left join users u on u.id = e.user_id
      ${agentId ? sql`where e.agent_id = ${agentId}` : sql``}
      order by e.created_at desc limit ${limit}`;
    return c.json(
      rows.map(({ deliveries, ...mail }) => ({
        ...mail,
        // Zustellstatus gibt es nur für Mails, die an den Mail-Dienst übergeben wurden
        delivery:
          mail.status === "queued" && mail.direction === "outbound"
            ? {
                state: overallDeliveryState([...mail.toAddresses, ...mail.ccAddresses], deliveries),
                recipients: deliveries.map((d) => ({ ...d, hint: d.status === "delivered" ? null : describeDeliveryProblem(d.detail, d.dsn) })),
              }
            : null,
      })),
    );
  });

  // ---- Verzögerte Mail sofort erneut zustellen ---------------------------------------------
  api.post("/emails/:id/retry", async (c) => {
    const id = z.uuid().safeParse(c.req.param("id"));
    if (!id.success) throw new HTTPException(400, { message: "Ungültige ID" });
    if (!deps.mailDelivery) throw new HTTPException(400, { message: "Kein Mail-Dienst konfiguriert" });
    try {
      return c.json({ ok: true, state: await retryDelivery(sql, deps.mailDelivery, id.data) });
    } catch (err) {
      if (err instanceof DeliveryRetryError) throw new HTTPException(err.httpStatus, { message: err.message });
      throw err;
    }
  });
}

type EmailRow = {
  direction: "outbound" | "inbound";
  status: "queued" | "failed" | "blocked";
  toAddresses: string[];
  ccAddresses: string[];
};
type DeliveryJson = { recipient: string; status: DeliveryStatus; dsn: string | null; detail: string | null; relay: string | null; updatedAt: string };
