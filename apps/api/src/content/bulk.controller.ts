import { Body, Controller, Get, HttpCode, Param, Post, Query, Req, UseGuards } from "@nestjs/common";
import { Throttle } from "@nestjs/throttler";
import type { Request } from "express";
import { IsBoolean, IsIn, IsNotEmpty, IsOptional, IsString, MaxLength } from "class-validator";
import { Public } from "../auth/decorators";
import { AgentTokenGuard } from "./agent-token.guard";
import { BulkService, type BulkAction, type BulkToken } from "./bulk.service";

type TokenReq = Request & { apiToken: BulkToken };

class BulkJobDto {
    @IsString() @IsNotEmpty() type!: string;
    @IsIn(["upsert", "publish"]) action!: BulkAction;
    @IsOptional() @IsString() @MaxLength(20) locale?: string;
    /** Publish what an earlier upload job wrote, with nothing to send. */
    @IsOptional() @IsString() fromJob?: string;
    /** With fromJob: also publish entries holding someone else's draft or pending edit. */
    @IsOptional() @IsBoolean() includeOthers?: boolean;
    /** Publish: mark each entry Approved and publish it, with no review request. */
    @IsOptional() @IsBoolean() approve?: boolean;
}

/**
 * Bulk upload and publish for AGENT and ADMIN tokens (see bulk.service.ts):
 * 1. POST agent-bulk/jobs           { type, action: "upsert" | "publish", fromJob?, includeOthers?, approve? }
 * 2. POST agent-bulk/jobs/:id/items NDJSON (gzip allowed), as many parts as needed.
 *    upsert lines: { slug | id, title?, data?, ifHash? }; publish lines: { slug | id, ifHash? }
 * 3. POST agent-bulk/jobs/:id/start (again to carry on a stopped job)
 * 4. GET  agent-bulk/jobs/:id, .../items?after=&outcome=, .../verify
 * Nothing is published except by a publish job, which takes only listed entries.
 */
@Controller("agent-bulk/jobs")
@Public()
@UseGuards(AgentTokenGuard)
@Throttle({ default: { limit: 600, ttl: 60_000 } })
export class BulkController {
    constructor(private readonly bulk: BulkService) {}

    @Post()
    create(@Req() req: TokenReq, @Body() dto: BulkJobDto) {
        return this.bulk.create(req.apiToken, dto);
    }

    @Post(":id/items")
    @HttpCode(200)
    upload(@Req() req: TokenReq, @Param("id") id: string) {
        return this.bulk.upload(req.apiToken, id, req);
    }

    @Post(":id/start")
    @HttpCode(202)
    start(@Req() req: TokenReq, @Param("id") id: string) {
        return this.bulk.start(req.apiToken, id);
    }

    @Get(":id")
    status(@Req() req: TokenReq, @Param("id") id: string) {
        return this.bulk.status(req.apiToken, id);
    }

    @Get(":id/items")
    items(@Req() req: TokenReq, @Param("id") id: string, @Query() q: { after?: string; outcome?: string; limit?: string }) {
        return this.bulk.items(req.apiToken, id, q);
    }

    @Get(":id/verify")
    verify(@Req() req: TokenReq, @Param("id") id: string) {
        return this.bulk.verify(req.apiToken, id);
    }
}
