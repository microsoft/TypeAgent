// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import { TypeAgentAPIWebServer } from "../src/webServer.js";
import { isAllowedApiHost, parseHostHeader } from "../src/hostPolicy.js";
import {
    isAuthorizedActionRequest,
    resolveActionToken,
} from "../src/actionToken.js";
import { formatActionCommand } from "../src/actionCommand.js";

describe("isAllowedApiHost", () => {
    it.each(["localhost", "localhost:3000", "127.0.0.1:3000", "[::1]:3000"])(
        "accepts loopback host %p",
        (host) => {
            expect(isAllowedApiHost(host, "127.0.0.1")).toBe(true);
        },
    );

    it.each([
        "attacker.example:3000",
        "evil@127.0.0.1",
        "127.0.0.1/path",
        "",
        undefined,
    ])("refuses host %p", (host) => {
        expect(isAllowedApiHost(host, "127.0.0.1")).toBe(false);
    });

    it("accepts a specific bind address but not a wildcard", () => {
        expect(isAllowedApiHost("10.0.0.5:3000", "10.0.0.5")).toBe(true);
        expect(isAllowedApiHost("10.0.0.5:3000", "0.0.0.0")).toBe(false);
    });

    it("parses only plain host[:port] values", () => {
        expect(parseHostHeader("Example.COM:80")).toBe("example.com");
        expect(parseHostHeader("[::1]:3000")).toBe("[::1]");
        expect(parseHostHeader("a b")).toBeUndefined();
    });
});

describe("action token", () => {
    it("accepts only the matching bearer token", () => {
        expect(isAuthorizedActionRequest("Bearer secret", "secret")).toBe(true);
        expect(isAuthorizedActionRequest("Bearer other", "secret")).toBe(false);
        expect(isAuthorizedActionRequest("secret", "secret")).toBe(false);
        expect(isAuthorizedActionRequest(undefined, "secret")).toBe(false);
    });

    it("generates and stores a token when none is configured", () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), "api-token-"));
        const saved = process.env.TYPEAGENT_API_ACTION_TOKEN;
        delete process.env.TYPEAGENT_API_ACTION_TOKEN;
        try {
            const resolved = resolveActionToken(dir);
            expect(resolved.token.length).toBeGreaterThanOrEqual(32);
            expect(resolved.filePath).toBeDefined();
            expect(fs.readFileSync(resolved.filePath!, "utf8").trim()).toBe(
                resolved.token,
            );
        } finally {
            if (saved !== undefined) {
                process.env.TYPEAGENT_API_ACTION_TOKEN = saved;
            }
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });
});

describe("formatActionCommand", () => {
    it("encodes parameters as one single-quoted JSON token", () => {
        const command = formatActionCommand({
            schemaName: "player",
            actionName: "playTrack",
            parameters: { trackName: "Don't Stop' --flag x" },
        });
        expect(command).toBe(
            `@action player playTrack --parameters '{"trackName":"Don\\u0027t Stop\\u0027 --flag x"}'`,
        );
        const json = command.substring(
            command.indexOf("'") + 1,
            command.lastIndexOf("'"),
        );
        expect(JSON.parse(json)).toEqual({
            trackName: "Don't Stop' --flag x",
        });
    });

    it.each([
        { schemaName: "a b", actionName: "x" },
        { schemaName: "player", actionName: "x --reset" },
        { schemaName: "player", actionName: "x'y" },
        { schemaName: 1, actionName: "x" },
        { schemaName: "player", actionName: "x", parameters: [1] },
        { schemaName: "player", actionName: "x", parameters: "s" },
    ])("refuses %p", (action) => {
        expect(() => formatActionCommand(action)).toThrow();
    });
});

describe("/action/ endpoint", () => {
    const token = "endpoint-test-token";
    let wwwroot: string;
    let server: TypeAgentAPIWebServer;
    let port: number;
    const received: unknown[] = [];

    beforeAll(async () => {
        wwwroot = fs.mkdtempSync(path.join(os.tmpdir(), "api-action-"));
        server = new TypeAgentAPIWebServer(
            {
                wwwroot,
                port: 0,
                broadcast: false,
                blobBackupEnabled: false,
            },
            async (action) => {
                received.push(action);
            },
            token,
        );
        await new Promise<void>((resolve, reject) => {
            server.server.once("error", reject);
            server.server.listen(0, "127.0.0.1", resolve);
        });
        port = (server.server.address() as AddressInfo).port;
    });

    afterAll(async () => {
        await new Promise<void>((resolve) =>
            server.server.close(() => resolve()),
        );
        fs.rmSync(wwwroot, { recursive: true, force: true });
    });

    beforeEach(() => {
        received.length = 0;
    });

    function send(
        method: string,
        headers: Record<string, string>,
        body?: string,
    ): Promise<number> {
        return new Promise((resolve, reject) => {
            const request = http.request(
                {
                    host: "127.0.0.1",
                    port,
                    path: "/action/",
                    method,
                    headers: { host: `localhost:${port}`, ...headers },
                },
                (response) => {
                    response.resume();
                    response.on("end", () => resolve(response.statusCode!));
                },
            );
            request.on("error", reject);
            request.end(body);
        });
    }

    const action = JSON.stringify({
        schemaName: "player",
        actionName: "pause",
    });
    const authorized = {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
    };

    it("runs an authorized JSON POST", async () => {
        expect(await send("POST", authorized, action)).toBe(200);
        expect(received).toEqual([JSON.parse(action)]);
    });

    it.each([
        [
            "an unrecognized Host",
            "POST",
            { ...authorized, host: "other.test" },
            421,
        ],
        ["GET", "GET", authorized, 405],
        [
            "a missing token",
            "POST",
            { "content-type": "application/json" },
            401,
        ],
        [
            "a wrong token",
            "POST",
            { ...authorized, authorization: "Bearer nope" },
            401,
        ],
        [
            "a non-JSON body type",
            "POST",
            { ...authorized, "content-type": "text/plain" },
            415,
        ],
        [
            "a cross-site browser request",
            "POST",
            { ...authorized, origin: "https://evil.test" },
            403,
        ],
    ])("refuses %s", async (_label, method, headers, status) => {
        expect(await send(method, headers, action)).toBe(status);
        expect(received).toEqual([]);
    });
});
