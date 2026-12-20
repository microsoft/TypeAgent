// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";

/**
 * Bearer token an operator shares with remote `/action/` clients (an IoT
 * device's configuration, a curl `Authorization` header). When unset, the
 * server generates a token per run and writes it to a file only the current
 * account can read, which serves clients on the same machine.
 */
export const ACTION_TOKEN_ENV = "TYPEAGENT_API_ACTION_TOKEN";
export const ACTION_TOKEN_FILE_NAME = "api-action-token";

export type ActionToken = {
    token: string;
    source: "environment" | "generated";
    /** Where a generated token was written; undefined for the env token. */
    filePath?: string;
};

export function resolveActionToken(instanceDir: string): ActionToken {
    const configured = process.env[ACTION_TOKEN_ENV]?.trim();
    if (configured) {
        return { token: configured, source: "environment" };
    }
    const token = randomBytes(32).toString("base64url");
    const filePath = path.join(instanceDir, ACTION_TOKEN_FILE_NAME);
    mkdirSync(instanceDir, { recursive: true });
    // mode is honored on POSIX; on Windows the file inherits the per-user
    // ACL of the instance directory under the user's profile.
    writeFileSync(filePath, token, { encoding: "utf8", mode: 0o600 });
    return { token, source: "generated", filePath };
}

/**
 * Constant-time check of an `Authorization: Bearer <token>` header. Both
 * sides are hashed first so a length difference doesn't short-circuit the
 * comparison.
 */
export function isAuthorizedActionRequest(
    authorization: string | string[] | undefined,
    expectedToken: string,
): boolean {
    if (typeof authorization !== "string" || expectedToken === "") {
        return false;
    }
    const match = /^Bearer\s+(\S+)\s*$/i.exec(authorization);
    if (match === null) {
        return false;
    }
    const digest = (value: string) =>
        createHash("sha256").update(value, "utf8").digest();
    return timingSafeEqual(digest(match[1]), digest(expectedToken));
}
