// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { MultiSinkLogger } from "./logger.js";
import { createDebugLoggerSink } from "./debugLoggerSink.js";

export class PromptLogger {
    private readonly logger = new MultiSinkLogger([createDebugLoggerSink()]);

    logModelRequest = (requestContent: unknown) => {
        this.logger.logEvent("modelRequest", { requestContent });
    };
}

export function createPromptLogger(): PromptLogger {
    return new PromptLogger();
}
