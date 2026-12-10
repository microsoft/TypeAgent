// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { createOllamaChatModel } from "../src/ollamaModels.js";
import { ModelType } from "../src/apiTypes.js";

test("streaming and nonstreaming requests send completion settings as options", async () => {
    const previous = globalThis.fetch;
    const bodies: Record<string, unknown>[] = [];
    globalThis.fetch = async (_url, init) => {
        bodies.push(JSON.parse(String(init?.body)));
        return new Response(
            JSON.stringify({
                done: false,
                message: { role: "assistant", content: "answer" },
            }),
            { status: 200 },
        );
    };
    try {
        const model = createOllamaChatModel(
            {
                provider: "ollama",
                modelType: ModelType.Chat,
                endpoint: "http://ollama.invalid/api/chat",
                modelName: "phi3",
            },
            { temperature: 0.5, seed: 42, top_p: 0.9 },
        );

        expect((await model.complete("question")).success).toBe(true);
        const stream = await model.completeStream("question");
        if (!stream.success) throw new Error(stream.message);
        for await (const _ of stream.data) {
        }

        expect(bodies).toHaveLength(2);
        expect(bodies[1].stream).toBe(true);
        expect(bodies[1].options).toEqual(bodies[0].options);
        expect(bodies[1]).not.toHaveProperty("temperature");
    } finally {
        globalThis.fetch = previous;
    }
});
