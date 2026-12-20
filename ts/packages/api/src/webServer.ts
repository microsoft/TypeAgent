// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { getMimeType } from "@typeagent/typechat-utils";
import { isAllowedApiOrigin, resolveCorsOrigin } from "./originPolicy.js";
import {
    LOOPBACK_HOST,
    isLoopbackHost,
} from "@typeagent/websocket-utils/loopback";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import {
    createServer,
    IncomingHttpHeaders,
    IncomingMessage,
    OutgoingHttpHeaders,
    Server,
    ServerResponse,
} from "node:http";
import { isAllowedApiHost } from "./hostPolicy.js";
import { isAuthorizedActionRequest } from "./actionToken.js";
import {
    createServer as createSecureServer,
    Server as SecureServer,
} from "node:https";
import path from "node:path";

const DEFAULT_PORT = 3000;
const SECURE_PORT = 3443;

export type TypeAgentAPIServerConfig = {
    wwwroot: string;
    port: number;
    /**
     * Address to bind. Defaults to loopback so the unauthenticated
     * `/action/` endpoint and dispatcher WebSocket are reachable only from
     * this machine. Set it (or TYPEAGENT_API_HOST, which wins) to
     * `0.0.0.0` when hosting the container image, where the port is
     * published deliberately and the container is the isolation boundary.
     */
    host?: string;
    broadcast: boolean;
    blobBackupEnabled: boolean;
    storageProvider?: "azure" | "aws";
};

/**
 * Address the servers bind to. TYPEAGENT_API_HOST overrides the config file
 * so the container image can widen the bind without editing `data/config.json`.
 */
export function resolveListenHost(config: TypeAgentAPIServerConfig): string {
    return (
        process.env.TYPEAGENT_API_HOST?.trim() ||
        config.host?.trim() ||
        LOOPBACK_HOST
    );
}

/**
 * Whether a request is allowed to submit an action. `/action/` runs the
 * request through the dispatcher with the local user's permissions - it can
 * send mail, write files, and drive the browser - and carries no
 * authentication, so a request that a web page could have caused must be
 * refused.
 *
 * Two header checks, because neither covers every case on its own:
 *  - `Origin` is sent by fetch/XHR and by form posts, and identifies the page
 *    that made the request. Only the served loopback origins are honored.
 *  - `Sec-Fetch-Site` is sent by current browsers on *every* request,
 *    including `<img src=...>` and top-level navigations that carry no
 *    Origin. `cross-site` and `same-site` (another loopback port counts as
 *    same-site) are refused; `same-origin` (the chat view this server
 *    serves) and `none` (the user typed the URL) are allowed.
 *
 * Non-browser clients (curl, an IoT device) send neither header and are
 * allowed. This check is defense in depth: `/action/` also requires a POST
 * with a bearer token (see actionToken.ts), which a page can't supply, and
 * every request must pass the `Host` check in hostPolicy.ts.
 */
export function isTrustedActionRequest(headers: IncomingHttpHeaders): boolean {
    const origin = headers.origin;
    if (origin !== undefined && !isAllowedApiOrigin(origin)) {
        return false;
    }
    const site = headers["sec-fetch-site"];
    return site === undefined || site === "same-origin" || site === "none";
}

const MAX_ACTION_BODY_BYTES = 64 * 1024;

function readBody(request: IncomingMessage, limit: number): Promise<string> {
    return new Promise((resolve, reject) => {
        const chunks: Buffer[] = [];
        let size = 0;
        request.on("data", (chunk: Buffer) => {
            size += chunk.length;
            if (size > limit) {
                reject(new Error("Request body too large"));
                request.destroy();
                return;
            }
            chunks.push(chunk);
        });
        request.on("end", () =>
            resolve(Buffer.concat(chunks).toString("utf8")),
        );
        request.on("error", reject);
    });
}

function isJsonContentType(value: string | undefined): boolean {
    return (
        value !== undefined &&
        value.split(";")[0].trim().toLowerCase() === "application/json"
    );
}

function sendJson(response: ServerResponse, status: number, body: unknown) {
    response.writeHead(status, { "Content-Type": "application/json" });
    response.end(JSON.stringify(body));
}

export class TypeAgentAPIWebServer {
    public server: Server<any, any>;
    private secureServer: SecureServer<any, any> | undefined;
    private actionHandler: (action: any) => unknown;
    private config: TypeAgentAPIServerConfig;
    readonly listenHost: string;

    constructor(
        config: TypeAgentAPIServerConfig,
        actionHandler: (action: any) => unknown,
        private readonly actionToken: string,
    ) {
        this.config = config;
        this.listenHost = resolveListenHost(config);

        // web server
        this.server = createServer((request: any, response: any) => {
            this.serve(config, request, response);
        });

        // secure webserver
        if (
            existsSync(".cert/localhost+2-key.pem") &&
            existsSync(".cert/localhost+2.pem")
        ) {
            this.secureServer = createSecureServer(
                {
                    key: readFileSync(".cert/localhost+2-key.pem"), // path to localhost+2-key.pem
                    cert: readFileSync(".cert/localhost+2.pem"), // path to localhost+2.pem
                    requestCert: false,
                    rejectUnauthorized: true,
                },
                (request: any, response: any) => {
                    this.serve(config, request, response);
                },
            );
        } else {
            console.warn(
                "SSL Certificates NOT found, cannot listen for https:// requests!",
            );
        }

        // action handler
        this.actionHandler = actionHandler;
    }

    serve(config: TypeAgentAPIServerConfig, request: any, response: any) {
        if (!isAllowedApiHost(request.headers.host, this.listenHost)) {
            console.warn(
                `Refused request for host '${request.headers.host}' (${request.socket.remoteAddress})`,
            );
            response.writeHead(421, { "Content-Type": "text/plain" });
            response.end("Misdirected Request\n");
            return;
        }

        // serve up the requested file if we have it
        const root: string = path.resolve(config.wwwroot);
        let requestedFile: string =
            request.url == "/" || request.url === undefined
                ? "index.html"
                : request.url;

        // special case - dev helper
        if (requestedFile == "/__/__headers") {
            return this.printHeaders(request, response);
        }

        const url = new URL(request.url, "http://localhost");
        if (url.pathname == "/action/") {
            void this.serveAction(request, response);
            return;
        }

        // make sure requested file falls under web root
        try {
            requestedFile = realpathSync(
                path.resolve(path.join(root, requestedFile)),
            );
            if (!requestedFile.startsWith(root)) {
                response.statusCode = 403;
                response.end();
                return;
            }

            // serve requested file
            if (existsSync(requestedFile)) {
                const headers: OutgoingHttpHeaders = {
                    "Content-Type": getMimeType(path.extname(requestedFile)),
                    // Responses differ by Origin, so caches must key on it.
                    Vary: "Origin",
                    //"Permissions-Policy": "camera=(self)", // allow access to getUserMedia() for the camera
                };
                const corsOrigin = resolveCorsOrigin(request.headers?.origin);
                if (corsOrigin !== undefined) {
                    headers["Access-Control-Allow-Origin"] = corsOrigin;
                }
                response.writeHead(200, headers);
                response.end(readFileSync(requestedFile).toString());

                console.log(`Served '${requestedFile}' as '${request.url}'`);
                return;
            }
        } catch (error) {
            response.writeHead(404, { "Content-Type": "text/plain" });
            response.end("File Not Found!\n");

            console.log(`Unable to serve '${request.url}', 404. ${error}`);
            return;
        }

        response.writeHead(400, { "Content-Type": "text/plain" });
        response.end("Invalid Request!\n");
    }

    /**
     * `/action/` dispatches with the local user's permissions, so it only
     * accepts `POST` with a JSON body and `Authorization: Bearer <token>`.
     * A web page can't attach that header to a cross-origin request without
     * a CORS preflight this server never approves, and can't learn the token.
     */
    private async serveAction(
        request: IncomingMessage,
        response: ServerResponse,
    ) {
        if (request.method !== "POST") {
            response.writeHead(405, {
                Allow: "POST",
                "Content-Type": "application/json",
            });
            response.end(JSON.stringify({ error: "Method Not Allowed" }));
            return;
        }
        if (!isTrustedActionRequest(request.headers)) {
            console.warn(
                `Refused action request from origin '${request.headers.origin}' (${request.socket.remoteAddress})`,
            );
            sendJson(response, 403, { error: "Forbidden" });
            return;
        }
        if (
            !isAuthorizedActionRequest(
                request.headers.authorization,
                this.actionToken,
            )
        ) {
            response.writeHead(401, {
                "Content-Type": "application/json",
                "WWW-Authenticate": "Bearer",
            });
            response.end(JSON.stringify({ error: "Unauthorized" }));
            return;
        }
        if (!isJsonContentType(request.headers["content-type"])) {
            sendJson(response, 415, { error: "Expected application/json" });
            return;
        }

        let action: unknown;
        try {
            action = JSON.parse(await readBody(request, MAX_ACTION_BODY_BYTES));
        } catch (ex) {
            sendJson(response, 400, {
                error: ex instanceof Error ? ex.message : "Invalid request",
            });
            return;
        }

        try {
            console.log(
                "Received action request: ",
                JSON.stringify(action, null, 2),
            );
            const actionResult = await this.actionHandler(action);
            sendJson(response, 200, actionResult ?? {});
        } catch (ex) {
            console.error("Action handler failed", ex);
            sendJson(response, 500, {
                error: "Internal Server Error",
            });
        }
    }

    start() {
        const host = this.listenHost;
        const port = this.config.port ?? DEFAULT_PORT;
        if (!isLoopbackHost(host)) {
            console.warn(
                `WARNING: binding ${host} exposes this server to the network. It has no authentication - anyone who can reach the port can dispatch actions as you (send mail, read files, drive the browser).`,
            );
        }

        this.server.listen(port, host, () => {
            console.log(`Listening at http://${host}:${port}`);
        });

        this.secureServer?.listen(SECURE_PORT, host, () => {
            console.log(`Listening securely at https://${host}:${SECURE_PORT}`);
        });
    }

    stop() {
        this.server.close();
    }

    printHeaders(request: any, response: any): boolean {
        const headers = request.headers;

        // Convert headers object to a JSON string
        const headersJson = JSON.stringify(headers, null, 2);

        response.writeHead(200, {
            "Content-Type": "text/html",
        });

        // Send the HTML page with headers
        response.end(`
          <!DOCTYPE html>
          <html lang="en">
          <head>
            <meta charset="UTF-8">
            <meta name="viewport" content="width=device-width, initial-scale=1.0">
            <title>HTTP Headers</title>
          </head>
          <body>
            <h3>Client IP: ${request.socket.remoteAddress}</h3>
            <h2>HTTP Headers</h2>
            <pre>${headersJson}</pre>
          </body>
          </html>
        `);

        console.warn(`Served HTTP headers for ${request.url}`);

        return true;
    }
}
