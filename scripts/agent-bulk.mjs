#!/usr/bin/env node
// Bulk upload and publish through the agent API.
//
//   node scripts/agent-bulk.mjs upsert  <type> <items.ndjson>
//   node scripts/agent-bulk.mjs publish <type> --from-job <id> [--approve] [--include-others]
//   node scripts/agent-bulk.mjs publish <type> <items.ndjson> [--approve]
//   node scripts/agent-bulk.mjs resume  <job id>
//   node scripts/agent-bulk.mjs verify  <job id>
//
// Needs FLOWCMS_URL and FLOWCMS_AGENT_TOKEN. An items file has one JSON object a
// line: {"slug": "...", "data": {...}} to upsert, {"slug": "..."} to publish.
import { createReadStream } from "node:fs";
import { createInterface } from "node:readline";
import { gzipSync } from "node:zlib";

const PART_BYTES = 40 * 1024 * 1024; // before gzip; well inside any proxy's limit
const base = (process.env.FLOWCMS_URL ?? "").replace(/\/+$/, "").replace(/\/api$/, "") + "/api/agent-bulk/jobs";
const token = process.env.FLOWCMS_AGENT_TOKEN;

async function call(method, path, body, headers = { "Content-Type": "application/json" }) {
    for (let attempt = 1; ; attempt++) {
        let response;
        try {
            response = await fetch(base + path, { method, body, headers: { Authorization: `Bearer ${token}`, "User-Agent": "flowcms-bulk/1.0", ...headers } });
        } catch (e) {
            if (attempt < 5) {
                await new Promise((r) => setTimeout(r, 2000 * attempt));
                continue;
            }
            throw e;
        }
        // Creating a job is not repeated blindly; everything else is safe to send again.
        if ((response.status === 429 || response.status >= 502) && attempt < 5 && !(method === "POST" && path === "")) {
            await new Promise((r) => setTimeout(r, 5000 * attempt));
            continue;
        }
        const text = await response.text();
        if (!response.ok) throw new Error(`${method} ${path || "/"}: ${response.status} ${text.slice(0, 300)}`);
        return JSON.parse(text);
    }
}

async function upload(id, file) {
    let part = [];
    let bytes = 0;
    let sent = 0;
    const send = async () => {
        if (!part.length) return;
        const r = await call("POST", `/${id}/items`, gzipSync(part.join("\n")), { "Content-Type": "application/x-ndjson", "Content-Encoding": "gzip" });
        sent += r.received;
        console.log(`  sent ${sent}`);
        for (const e of r.errors.slice(0, 5)) console.log(`  rejected line ${e.line} of this part: ${e.error}`);
        if (r.rejected) process.exitCode = 1;
        part = [];
        bytes = 0;
    };
    for await (const line of createInterface({ input: createReadStream(file), crlfDelay: Infinity })) {
        if (!line.trim()) continue;
        part.push(line);
        bytes += line.length;
        if (bytes >= PART_BYTES) await send();
    }
    await send();
}

async function finish(id) {
    await call("POST", `/${id}/start`);
    for (let wait = 500; ; wait = Math.min(wait * 1.5, 5000)) {
        await new Promise((r) => setTimeout(r, wait));
        const s = await call("GET", `/${id}`);
        console.log(`  ${s.status} ${JSON.stringify(s.counts)}`);
        if (s.status === "RUNNING" || s.status === "UPLOADING") continue;
        if (s.status === "FAILED") throw new Error(`job ${id}: ${s.error}. Carry on with: resume ${id}`);
        if (s.counts.failed || s.counts.skipped) {
            process.exitCode = 1;
            for (const outcome of ["failed", "skipped"]) {
                const { items } = await call("GET", `/${id}/items?outcome=${outcome}&limit=10`);
                for (const i of items) console.log(`  ${outcome} ${i.slug ?? i.entryId}: ${i.error}`);
            }
        }
        console.log("  verify", JSON.stringify(await call("GET", `/${id}/verify`)));
        return;
    }
}

const argv = process.argv.slice(2);
const bool = (name) => argv.includes(name) && !!argv.splice(argv.indexOf(name), 1);
const value = (name) => (argv.includes(name) ? argv.splice(argv.indexOf(name), 2)[1] : undefined);
const approve = bool("--approve");
const includeOthers = bool("--include-others");
const fromJob = value("--from-job");
const [command, a, b] = argv;
if (!token || !process.env.FLOWCMS_URL) throw new Error("Set FLOWCMS_URL and FLOWCMS_AGENT_TOKEN.");

if (command === "verify") console.log(await call("GET", `/${a}/verify`));
else if (command === "resume") await finish(a);
else if ((command === "upsert" && b) || (command === "publish" && (b || fromJob))) {
    const job = await call("POST", "", JSON.stringify({ type: a, action: command, ...(fromJob ? { fromJob, includeOthers } : {}), ...(approve ? { approve } : {}) }));
    console.log(`job ${job.id}`);
    if (b) await upload(job.id, b);
    await finish(job.id);
} else {
    console.error("usage: agent-bulk.mjs upsert <type> <file> | publish <type> (<file> | --from-job <id>) [--approve] [--include-others] | resume <job> | verify <job>");
    process.exit(2);
}
