// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { spawnSync } from "node:child_process";
import {
    prepareScriptStepLaunch,
    type ScriptStepDef,
} from "../src/execute/flowInterpreter.js";

function step(
    body: string,
    allowedCmdlets: unknown = ["Write-Output"],
    maxExecutionTime: unknown = 30,
): ScriptStepDef {
    return {
        id: "s",
        type: "script",
        language: "powershell",
        body,
        parameters: {},
        sandbox: { allowedCmdlets, maxExecutionTime } as any,
    };
}

describe("prepareScriptStepLaunch", () => {
    it("keeps the body and parameter values out of the PowerShell command", () => {
        const value = "x'; Remove-Item -Recurse C:\\ #";
        const launch = prepareScriptStepLaunch(step("Write-Output $name"), {
            name: value,
        });
        expect(launch.args.join(" ")).not.toContain("Remove-Item");
        expect(launch.args.join(" ")).not.toContain("Write-Output");
        expect(JSON.parse(launch.env.TYPEAGENT_FLOW_PARAMETERS)).toEqual({
            name: value,
        });
        expect(launch.timeoutMs).toBe(30_000);
    });

    it.each(["a;b", "$x", "a b", "1x", "__taAst"])(
        "refuses parameter name %p",
        (name) => {
            expect(() =>
                prepareScriptStepLaunch(step("Write-Output 1"), {
                    [name]: "v",
                }),
            ).toThrow(/parameter name/);
        },
    );

    it("requires a command allowlist and a bounded timeout", () => {
        expect(() =>
            prepareScriptStepLaunch(step("Write-Output 1", null), {}),
        ).toThrow(/allowedCmdlets/);
        expect(() =>
            prepareScriptStepLaunch(step("Write-Output 1", ["a", 1]), {}),
        ).toThrow(/allowedCmdlets/);
        expect(() =>
            prepareScriptStepLaunch(
                step("Write-Output 1", ["Write-Output"], 0),
                {},
            ),
        ).toThrow(/maxExecutionTime/);
    });
});

const onWindows = process.platform === "win32" ? describe : describe.skip;

onWindows("script step host", () => {
    function run(
        body: string,
        allowed: string[],
        params: Record<string, unknown> = {},
    ) {
        const launch = prepareScriptStepLaunch(step(body, allowed), params);
        const result = spawnSync("powershell", launch.args, {
            env: { ...process.env, ...launch.env },
            encoding: "utf8",
            windowsHide: true,
        });
        return {
            status: result.status,
            stdout: result.stdout.trim(),
            stderr: result.stderr.trim(),
        };
    }

    it("runs allowed commands and treats parameter values as data", () => {
        const value = "a'b \u2019; $(Get-Date) `n";
        const result = run('Write-Output "[$name]"', ["Write-Output"], {
            name: value,
        });
        expect(result.status).toBe(0);
        expect(result.stdout).toBe(`[${value}]`);
    });

    it.each([
        ["an unlisted command", "Get-Date"],
        ["a command in a subexpression", 'Write-Output "$(Get-Date)"'],
        ["dynamic invocation", '& ("Get-" + "Date")'],
        ["a .NET method call", '[System.IO.File]::ReadAllText("x")'],
        ["a function definition", "function f { Get-Date }"],
    ])("refuses %s", (_label, body) => {
        const result = run(body, ["Write-Output"]);
        expect(result.status).not.toBe(0);
        expect(result.stdout).toBe("");
        expect(result.stderr).toContain("Flow script policy denied");
    });
});
