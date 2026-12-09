// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { ListObjectsV2Command } from "@aws-sdk/client-s3";
import { AWSStorageProvider } from "../src/storageProviders/awsStorageProvider.js";

describe("AWSStorageProvider.listRemoteFiles", () => {
    const originalEnv = process.env;

    beforeEach(() => {
        process.env = {
            ...originalEnv,
            AWS_S3_BUCKET_NAME: "bucket",
            AWS_S3_REGION: "us-west-2",
            AWS_ACCESS_KEY_ID: "test-key",
            AWS_SECRET_ACCESS_KEY: "test-secret",
        };
    });

    afterEach(() => {
        process.env = originalEnv;
    });

    it("returns the keys from every page of a truncated listing", async () => {
        const tokens: (string | undefined)[] = [];
        const provider = new AWSStorageProvider();
        (provider as any).s3Client = {
            send: async (command: ListObjectsV2Command) => {
                const token = command.input.ContinuationToken;
                tokens.push(token);
                return token === undefined
                    ? {
                          Contents: [{ Key: "first" }],
                          IsTruncated: true,
                          NextContinuationToken: "page-2",
                      }
                    : { Contents: [{ Key: "second" }], IsTruncated: false };
            },
        };

        const files = await provider.listRemoteFiles();

        expect(files).toEqual(["first", "second"]);
        expect(tokens).toEqual([undefined, "page-2"]);
    });
});
