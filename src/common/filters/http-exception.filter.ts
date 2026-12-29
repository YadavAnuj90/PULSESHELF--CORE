import {
  type ArgumentsHost,
  Catch,
  type ExceptionFilter,
  HttpException,
  HttpStatus,
} from "@nestjs/common";
import type { Response } from "express";

@Catch()
export class HttpExceptionFilter implements ExceptionFilter {
  catch(exception: unknown, host: ArgumentsHost) {
    const ctx = host.switchToHttp();
    const res = ctx.getResponse<Response>();

    if (exception instanceof HttpException) {
      const status = exception.getStatus();
      const body = exception.getResponse();

      if (typeof body === "string") {
        res.status(status).json({ ok: false, error: body });
        return;
      }

      const obj = body as {
        message?: string | string[];
        error?: string;
        fieldErrors?: Record<string, string>;
      };

      const message = Array.isArray(obj.message)
        ? obj.message[0]
        : (obj.message ?? obj.error ?? "Request failed.");

      res.status(status).json({
        ok: false,
        error: message,
        ...(obj.fieldErrors ? { fieldErrors: obj.fieldErrors } : {}),
      });
      return;
    }

    const bodyParserErr = exception as {
      type?: string;
      name?: string;
      status?: number;
      statusCode?: number;
    } | null;
    if (
      bodyParserErr &&
      (bodyParserErr.type === "entity.too.large" ||
        bodyParserErr.name === "PayloadTooLargeError" ||
        bodyParserErr.status === HttpStatus.PAYLOAD_TOO_LARGE ||
        bodyParserErr.statusCode === HttpStatus.PAYLOAD_TOO_LARGE)
    ) {
      res.status(HttpStatus.PAYLOAD_TOO_LARGE).json({
        ok: false,
        error: "Payload too large.",
      });
      return;
    }

    const req = ctx.getRequest<{ method?: string; route?: { path?: string } }>();
    const frames = exception instanceof Error ? (exception.stack?.split("\n").slice(1) ?? []) : [];
    const cause =
      exception instanceof Error
        ? (exception.cause as NodeJS.ErrnoException | undefined)?.code
        : undefined;
    console.error(
      JSON.stringify({
        type: "exception",
        id: res.getHeader("X-Request-ID"),
        method: req?.method,
        route: req?.route?.path,
        error: exception instanceof Error ? exception.name : "Unknown",
        code: typeof cause === "string" && /^[A-Z0-9_]{2,60}$/.test(cause) ? cause : undefined,
        frame: (frames.find((line) => /[\\/](src|dist)[\\/]/.test(line)) ?? frames[0])
          ?.trim()
          .slice(0, 200),
      }),
    );
    res.status(HttpStatus.INTERNAL_SERVER_ERROR).json({
      ok: false,
      error: "Internal server error.",
    });
  }
}
