import { Body, Controller, ForbiddenException, Get, Logger, Param, Post, Res } from "@nestjs/common";
import type { Response } from "express";
import { IsOptional, IsString, MaxLength } from "class-validator";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { CurrentUser } from "../auth/decorators";
import type { AuthUser } from "../auth/types";
import { BackupsService } from "./backups.service";

class CreateBackupDto {
    @IsOptional() @IsString() @MaxLength(300) note?: string;
}

class RollbackDto {
    /** The workspace's name, typed to confirm. */
    @IsString() confirm!: string;
}

/** Super Admin only, whatever other permissions a role holds. */
function requireSuperAdmin(user: AuthUser) {
    if (user.role.key !== "super_admin") throw new ForbiddenException("Only a Super Admin can manage backups and roll back the workspace.");
}

/** Workspace backups and the master rollback (Settings › Workspace › System). */
@Controller("backups")
export class BackupsController {
    constructor(private readonly backups: BackupsService) {}

    @Get()
    list(@CurrentUser() user: AuthUser) {
        requireSuperAdmin(user);
        return this.backups.list(user.workspaceId);
    }

    /** Whether a snapshot or rollback is running, and how the last one ended. */
    @Get("status")
    status(@CurrentUser() user: AuthUser) {
        requireSuperAdmin(user);
        return this.backups.status(user.workspaceId);
    }

    /** The snapshot, or `{ running: true }` when it takes more than a few seconds. */
    @Post()
    create(@CurrentUser() user: AuthUser, @Body() dto: CreateBackupDto) {
        requireSuperAdmin(user);
        return this.backups.start(user.workspaceId, dto.note?.trim() || undefined);
    }

    @Get(":id/download")
    async download(@CurrentUser() user: AuthUser, @Param("id") id: string, @Res() res: Response) {
        requireSuperAdmin(user);
        const b = await this.backups.download(user.workspaceId, id);
        res.setHeader("Content-Type", "application/octet-stream");
        res.setHeader("Content-Disposition", `attachment; filename="flowcms-backup-${b.createdAt.toISOString().slice(0, 19).replace(/:/g, "")}.json.br"`);
        res.setHeader("Content-Length", b.sizeBytes);
        try {
            await pipeline(Readable.from(b.data, { objectMode: true, highWaterMark: 1 }), res);
        } catch (e) {
            // The headers are sent: a cancelled or failed download can only be cut off.
            new Logger("Backups").warn(`download stopped: ${e instanceof Error ? e.message : e}`);
            res.destroy();
        }
    }

    @Post(":id/rollback")
    async rollback(@CurrentUser() user: AuthUser, @Param("id") id: string, @Body() dto: RollbackDto) {
        requireSuperAdmin(user);
        return this.backups.startRollback(user.workspaceId, id, dto.confirm);
    }
}
