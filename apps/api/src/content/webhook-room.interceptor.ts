import { Injectable, type CallHandler, type ExecutionContext, type NestInterceptor } from "@nestjs/common";
import type { Request } from "express";
import { ContentEntriesService } from "./content-entries.service";

/** A script that writes faster than the site answers its webhooks waits for them,
 *  so the unsent ones cannot pile up in memory. People in the studio never wait. */
@Injectable()
export class WebhookRoomInterceptor implements NestInterceptor {
    constructor(private readonly entries: ContentEntriesService) {}

    async intercept(ctx: ExecutionContext, next: CallHandler) {
        if (ctx.switchToHttp().getRequest<Request>().method !== "GET") await this.entries.room();
        return next.handle();
    }
}
