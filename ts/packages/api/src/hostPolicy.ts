// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { isLoopbackHost } from "@typeagent/websocket-utils/loopback";
import { parseAllowedOrigins } from "./originPolicy.js";

/**
 * Extra hostnames this server answers to, comma separated (for example
 * `typeagent.local,192.168.1.10`). Hostnames of
 * TYPEAGENT_API_ALLOWED_ORIGINS are accepted automatically.
 */
const ALLOWED_HOSTS_ENV = "TYPEAGENT_API_ALLOWED_HOSTS";
const ALLOWED_ORIGINS_ENV = "TYPEAGENT_API_ALLOWED_ORIGINS";

const HOST_HEADER =
    /^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*|\[[0-9a-f:.]+\])(?::\d{1,5})?$/;

/**
 * The hostname part of a `Host` header, lowercased, or undefined when the
 * header is missing or isn't a plain `host[:port]`. Userinfo, paths and other
 * URL syntax are refused rather than parsed.
 */
export function parseHostHeader(
    header: string | string[] | undefined,
): string | undefined {
    if (typeof header !== "string") {
        return undefined;
    }
    const value = header.trim().toLowerCase();
    if (!HOST_HEADER.test(value)) {
        return undefined;
    }
    if (value.startsWith("[")) {
        return value.substring(0, value.indexOf("]") + 1);
    }
    const colon = value.indexOf(":");
    return colon === -1 ? value : value.substring(0, colon);
}

function isWildcardBind(host: string): boolean {
    return host === "0.0.0.0" || host === "::" || host === "[::]";
}

/**
 * Whether a request's `Host` header names this server. Only hostnames this
 * server is meant to be reached by are accepted: loopback names, the
 * hostnames of TYPEAGENT_API_ALLOWED_ORIGINS, TYPEAGENT_API_ALLOWED_HOSTS,
 * and a specific (non-wildcard) bind address.
 */
export function isAllowedApiHost(
    header: string | string[] | undefined,
    listenHost: string,
): boolean {
    const hostname = parseHostHeader(header);
    if (hostname === undefined) {
        return false;
    }
    if (isLoopbackHost(hostname)) {
        return true;
    }
    const bind = listenHost.trim().toLowerCase();
    if (!isWildcardBind(bind)) {
        const bindName =
            bind.includes(":") && !bind.startsWith("[") ? `[${bind}]` : bind;
        if (hostname === bindName) {
            return true;
        }
    }
    for (const origin of parseAllowedOrigins(
        process.env[ALLOWED_ORIGINS_ENV],
    )) {
        if (new URL(origin).hostname === hostname) {
            return true;
        }
    }
    const extra = process.env[ALLOWED_HOSTS_ENV];
    if (extra !== undefined) {
        for (const entry of extra.split(",")) {
            if (parseHostHeader(entry) === hostname) {
                return true;
            }
        }
    }
    return false;
}
