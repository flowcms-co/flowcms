import { defineConfig } from "vitest/config";

export default defineConfig({
    test: {
        environment: "node",
        globals: true,
        include: ["src/**/*.spec.ts"],
        // The database specs share one database, and a rollback locks its content
        // tables: one file at a time.
        fileParallelism: process.env.RUN_DB_TESTS !== "1",
    },
});
