// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { test } from "node:test";
import { BaseServer } from "../dist/views/server/core/baseServer.js";
import { PDFRoutes } from "../dist/views/server/features/pdf/pdfRoutes.js";

async function listen(t, views) {
    const listener = createServer(views.getApp());
    t.after(() => new Promise((resolve) => listener.close(resolve)));
    listener.listen(0, "127.0.0.1");
    await once(listener, "listening");
    return listener.address().port;
}

test("the browser views server preserves port conflicts and PDF request errors", async (t) => {
    const views = new BaseServer({ port: 0 });
    new PDFRoutes().setupRoutes(views.getApp());

    const port = await listen(t, views);
    const base = `http://127.0.0.1:${port}`;
    const health = await fetch(`${base}/api/health`);
    assert.equal(health.status, 200);
    assert.equal((await health.json()).status, "healthy");

    await assert.rejects(
        new BaseServer({ port }).start(),
        /Port .* is already in use/,
    );

    const empty = await fetch(`${base}/api/pdf/url-to-id`, { method: "POST" });
    assert.equal(empty.status, 400);
    assert.deepEqual(await empty.json(), { error: "URL is required" });

    const unknown = await fetch(`${base}/api/pdf/unknown-document`);
    assert.equal(unknown.status, 404);
    assert.deepEqual(await unknown.json(), { error: "Document not found" });
});

test("the browser views server still enforces its request limit", async (t) => {
    const port = await listen(t, new BaseServer({ port: 0, rateLimitMax: 1 }));
    const url = `http://127.0.0.1:${port}/api/health`;
    assert.equal((await fetch(url)).status, 200);
    const limited = await fetch(url);
    assert.equal(limited.status, 429);
    assert.ok(limited.headers.has("retry-after"));
});
