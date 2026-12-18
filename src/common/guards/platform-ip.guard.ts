import {
  type CanActivate,
  type ExecutionContext,
  ForbiddenException,
  Injectable,
} from "@nestjs/common";
import type { Request } from "express";
import { ENV } from "../../config/env.config";
import { isIpAllowedByCidrs } from "../utils/cidr.util";

@Injectable()
export class PlatformIpGuard implements CanActivate {
  canActivate(context: ExecutionContext): boolean {
    const allowlist = ENV.platformAllowedCidrs;
    if (!allowlist || allowlist.length === 0) {
      return true;
    }
    const req = context.switchToHttp().getRequest<Request>();
    // Strictly use Express req.ip (governed by app.set("trust proxy", ...)) so raw X-Forwarded-For cannot spoof IPs.
    const clientIp = req.ip || req.socket?.remoteAddress || "";
    if (!isIpAllowedByCidrs(clientIp, allowlist)) {
      throw new ForbiddenException("Platform access denied from this IP address.");
    }
    return true;
  }
}
