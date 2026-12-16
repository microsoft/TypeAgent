// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

const ACTION_IDENTIFIER = /^[A-Za-z][A-Za-z0-9_.-]*$/;

/**
 * Build the `@action` command for a client-supplied action. The command
 * parser splits on whitespace and ends a quoted token at the first unescaped
 * quote, so names are restricted to identifier characters and the parameter
 * JSON carries no literal `'` (JSON's `\u0027` escape parses back to the same
 * value). Anything else could add arguments or flags to the command.
 */
export function formatActionCommand(action: unknown): string {
    if (typeof action !== "object" || action === null) {
        throw new Error("Invalid action");
    }
    const { schemaName, actionName, parameters } = action as Record<
        string,
        unknown
    >;
    if (
        typeof schemaName !== "string" ||
        !ACTION_IDENTIFIER.test(schemaName) ||
        typeof actionName !== "string" ||
        !ACTION_IDENTIFIER.test(actionName)
    ) {
        throw new Error("Invalid action name");
    }
    let command = `@action ${schemaName} ${actionName}`;
    if (parameters !== undefined && parameters !== null) {
        if (typeof parameters !== "object" || Array.isArray(parameters)) {
            throw new Error("Invalid action parameters");
        }
        if (Object.keys(parameters).length !== 0) {
            const json = JSON.stringify(parameters).replaceAll("'", "\\u0027");
            command += ` --parameters '${json}'`;
        }
    }
    return command;
}
