import { Module } from "@nestjs/common";
import { AiModule } from "../ai/ai.module";
import { KnowledgeModule } from "../knowledge/knowledge.module";
import { ContentModule } from "../content/content.module";
import { MailModule } from "../mail/mail.module";
import { NotificationsModule } from "../notifications/notifications.module";
import { AgentLinksController } from "./agent-links.controller";
import { LinkDigestService } from "./link-digest.service";
import { SeoController } from "./seo.controller";
import { SeoService } from "./seo.service";
import { SitePagesService } from "./site-pages.service";

@Module({
    imports: [AiModule, KnowledgeModule, ContentModule, MailModule, NotificationsModule],
    controllers: [SeoController, AgentLinksController],
    providers: [SeoService, SitePagesService, LinkDigestService],
    exports: [SeoService, SitePagesService],
})
export class SeoModule {}
