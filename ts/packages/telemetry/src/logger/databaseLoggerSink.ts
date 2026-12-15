// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { LoggerSink } from "./logger.js";
import { createMongoDBLoggerSink } from "./mongoLoggerSink.js";

export interface DatabaseLoggerSinkOptions {
    dbName: string;
    collectionName: string;
    isEnabled?: () => boolean;
    onErrorDisable?: (error: string) => void;
}

/**
 * Creates a MongoDB logger sink. Throws if MongoDB is not configured.
 */
export function createDatabaseLoggerSink(
    options: DatabaseLoggerSinkOptions,
): LoggerSink | undefined {
    return createMongoDBLoggerSink(
        options.dbName,
        options.collectionName,
        options.isEnabled,
        options.onErrorDisable,
    );
}
