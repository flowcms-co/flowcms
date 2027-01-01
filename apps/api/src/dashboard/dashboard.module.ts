import { Module } from "@nestjs/common";
import { DashboardController } from "./dashboard.controller";
import { DashboardService } from "./dashboard.service";
import { ContentModule } from "../content/content.module";
import { SeoModule } from "../seo/seo.module";

@Module({
    imports: [ContentModule, SeoModule],
    controllers: [DashboardController],
    providers: [DashboardService],
})
export class DashboardModule {}
