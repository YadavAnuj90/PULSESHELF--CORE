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
        : obj.message ?? obj.error ?? "Request failed.";

      res.status(status).json({
        ok: false,
        error: message,
        ...(obj.fieldErrors ? { fieldErrors: obj.fieldErrors } : {}),
      });
      return;
    }

    console.error(JSON.stringify({type:"exception",id:res.getHeader("X-Request-ID"),error:exception instanceof Error?exception.name:"Unknown",frame:exception instanceof Error?exception.stack?.split("\n").find(l=>l.trim().startsWith("at "))?.slice(0,200):undefined}));
    res.status(HttpStatus.INTERNAL_SERVER_ERROR).json({
      ok: false,
      error: "Internal server error.",
    });
  }
}
