import { Injectable, OnModuleDestroy, OnModuleInit } from "@nestjs/common";
import { PrismaClient } from "@flowcms/db";
import { guardWrites } from "./rollback-guard";

/**
 * Nest-managed Prisma client. Connects on module init, disconnects on shutdown.
 * Inject this anywhere you need database access.
 */
@Injectable()
export class PrismaService extends PrismaClient implements OnModuleInit, OnModuleDestroy {
    constructor() {
        super();
        return guardWrites(this);
    }

    async onModuleInit() {
        await this.$connect();
    }

    async onModuleDestroy() {
        await this.$disconnect();
    }
}
