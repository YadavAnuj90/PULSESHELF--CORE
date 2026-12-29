import { Injectable, Logger } from "@nestjs/common";
import * as crypto from "node:crypto";
import { ENV } from "../../config/env.config";

export interface EmailSendResult {
  delivered: boolean;
  driver: "resend" | "simulated_dev";
  messageId?: string;
  error?: string;
}

@Injectable()
export class EmailService {
  private readonly logger = new Logger(EmailService.name);

  verifyInboundHmac(rawPayload: string, signatureHeader?: string): boolean {
    if (!ENV.inboundWebhookSecret) return process.env.NODE_ENV==="test";
    if (!signatureHeader) return false;

    const cleanSig = signatureHeader.replace(/^sha256=/i, "").trim();
    const expected = crypto
      .createHmac("sha256", ENV.inboundWebhookSecret)
      .update(rawPayload)
      .digest("hex");

    const a = Buffer.from(cleanSig, "utf8");
    const b = Buffer.from(expected, "utf8");
    if (a.length !== b.length) return false;
    return crypto.timingSafeEqual(a, b);
  }

  async sendTransactional(params: {
    idempotencyKey?:string;
    signal?:AbortSignal;
    to: string;
    subject: string;
    text: string;
    html?: string;
    attachments?: Array<{
      filename: string;
      content: Buffer | string;
      contentType?: string;
    }>;
  }): Promise<EmailSendResult> {
    if (!ENV.resendApiKey) {
      this.logger.log(
        `[DEV EMAIL] To=${params.to} Subject="${params.subject}" Attachments=${params.attachments?.length ?? 0} (set RESEND_API_KEY for live dispatch)`
      );
      return {
        delivered: false,
        driver: "simulated_dev",
        messageId: `sim_mail_${Date.now()}`,
      };
    }

    try {
      const encodedAttachments = params.attachments?.map((a) => ({
        filename: a.filename,
        content: Buffer.isBuffer(a.content)
          ? a.content.toString("base64")
          : Buffer.from(a.content, "utf8").toString("base64"),
      }));

      const resp = await fetch("https://api.resend.com/emails", {
        method: "POST",
        ...(params.signal?{signal:params.signal}:{}),
        headers: {
          Authorization: `Bearer ${ENV.resendApiKey}`,
          ...(params.idempotencyKey?{"Idempotency-Key":params.idempotencyKey}:{}),
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          from: ENV.emailFrom,
          to: [params.to],
          subject: params.subject,
          text: params.text,
          ...(params.html ? { html: params.html } : {}),
          ...(encodedAttachments?.length ? { attachments: encodedAttachments } : {}),
        }),
      });

      const body = (await resp.json().catch(() => ({}))) as {
        id?: string;
        message?: string;
      };

      if (!resp.ok) {
        return {
          delivered: false,
          driver: "resend",
          error: body.message ?? `Resend HTTP ${resp.status}`,
        };
      }

      return {
        delivered: true,
        driver: "resend",
        messageId: body.id,
      };
    } catch (err) {
      return {
        delivered: false,
        driver: "resend",
        error: (err as Error).message,
      };
    }
  }
}
