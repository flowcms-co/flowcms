import { Body, Controller, Delete, Get, Param, Post, Put, UseGuards } from "@nestjs/common";
import { IsArray, IsBoolean, IsObject, IsOptional, IsString } from "class-validator";
import { PERMISSIONS } from "@flowcms/shared";
import { CurrentUser, RequirePermissions } from "../../auth/decorators";
import type { AuthUser } from "../../auth/types";
import { FeatureGuard, RequireFeature } from "../../license/feature.guard";
import { JobsService } from "../../jobs/jobs.service";
import { SimilarityService } from "./similarity.service";

class RuleDto {
    @IsString() contentTypeApiId!: string;
    @IsOptional() @IsString() groupByField?: string;
    @IsOptional() @IsString() hubField?: string;
    @IsOptional() @IsString() pathPrefix?: string;
    @IsArray() @IsString({ each: true }) maskFields!: string[];
    @IsArray() @IsString({ each: true }) excludeFields!: string[];
    @IsOptional() @IsBoolean() includeDrafts?: boolean;
    @IsOptional() @IsObject() bands?: Record<string, number>;
}

/** Repeated-text scores per cluster of pages. Scan and read are Community; editing rules is `similarity_meter`. */
@Controller("seo/similarity")
@RequirePermissions(PERMISSIONS.SEO_READ)
export class SimilarityController {
    constructor(private readonly similarity: SimilarityService, private readonly jobs: JobsService) {}

    @Get()
    latest(@CurrentUser() user: AuthUser) {
        return this.similarity.latest(user.workspaceId);
    }

    @Post("scan")
    @RequirePermissions(PERMISSIONS.SEO_MANAGE)
    scan(@CurrentUser() user: AuthUser) {
        return this.jobs.enqueue(user.workspaceId, user.id, "seo.similarityScan", "Scan page similarity", {});
    }

    @Get("rules")
    rules(@CurrentUser() user: AuthUser) {
        return this.similarity.rules(user.workspaceId);
    }

    @Put("rules/:key")
    @UseGuards(FeatureGuard)
    @RequireFeature("similarity_meter")
    @RequirePermissions(PERMISSIONS.SEO_MANAGE)
    put(@CurrentUser() user: AuthUser, @Param("key") key: string, @Body() dto: RuleDto) {
        return this.similarity.upsertRule(user.workspaceId, key, { ...dto, groupByField: dto.groupByField ?? "", includeDrafts: dto.includeDrafts ?? true });
    }

    @Delete("rules/:key")
    @UseGuards(FeatureGuard)
    @RequireFeature("similarity_meter")
    @RequirePermissions(PERMISSIONS.SEO_MANAGE)
    remove(@CurrentUser() user: AuthUser, @Param("key") key: string) {
        return this.similarity.deleteRule(user.workspaceId, key);
    }
}
