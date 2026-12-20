// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { type ActionContext, type ActionResult } from "@typeagent/agent-sdk";
import {
    createActionResultFromTextDisplay,
    createActionResultFromError,
} from "@typeagent/agent-sdk/helpers/action";
import { displayStatus } from "@typeagent/agent-sdk/helpers/display";
import { type CommandHandlerContext } from "../context/commandHandlerContext.js";
import { executeAction, executeActions } from "./actionHandlers.js";
import { toExecutableActions } from "@typeagent/agent-cache";
import type { FullAction, ParamObjectType } from "@typeagent/agent-cache";
import { getStructuredExecution } from "../structuredAction/executionHooks.js";

// ── Flow definition types ────────────────────────────────────────────────────

export type FlowParameterDef = {
    type: "string" | "number" | "boolean";
    required?: boolean;
    default?: unknown;
    description?: string;
};

export type ActionStepDef = {
    id: string;
    type?: undefined; // absent or undefined for action steps
    schemaName: string;
    actionName: string;
    parameters: Record<string, unknown>;
};

export type ScriptStepDef = {
    id: string;
    type: "script";
    language: "powershell";
    body: string;
    parameters: Record<string, unknown>;
    sandbox: {
        // Enforced: the only commands the body may call.
        allowedCmdlets: string[];
        // Not enforced by the dispatcher; they require OS-level containment.
        allowedPaths?: string[];
        maxExecutionTime: number;
        networkAccess?: boolean;
    };
};

export type FlowStepDef = ActionStepDef | ScriptStepDef;

export type FlowDefinition = {
    // Matches the actionName in userActions.mts (used as the dispatch key)
    name: string;
    description: string;
    parameters: Record<string, FlowParameterDef>;
    steps: FlowStepDef[];
};

// ── Step result ──────────────────────────────────────────────────────────────

type FlowStepResult = {
    actionResult: ActionResult;
    // Plain text extracted from the ActionResult (for ${stepId.text})
    text: string;
    // historyText parsed as JSON if valid, else the raw text (for ${stepId.data})
    data: unknown;
};

// ── Text extraction from ActionResult ────────────────────────────────────────

function extractText(result: ActionResult): string {
    if (result.error !== undefined) return `Error: ${result.error}`;
    const hist = result.historyText;
    if (hist !== undefined) return hist;
    const dc = result.displayContent;
    if (dc === undefined) return "";
    if (typeof dc === "string") return dc;
    if (Array.isArray(dc)) return (dc as string[]).join("\n");
    // TypedDisplayContent
    const typed = dc as { type?: string; content?: unknown };
    if (typed.type === "text" || typed.type === "markdown") {
        const c = typed.content;
        if (typeof c === "string") return c;
        if (Array.isArray(c)) return c.join("\n");
    }
    return "";
}

function tryParseJson(text: string): unknown {
    try {
        return JSON.parse(text);
    } catch {
        return undefined;
    }
}

// ── Parameter resolution ─────────────────────────────────────────────────────

function resolveRef(
    ref: string,
    flowParams: Record<string, unknown>,
    stepResults: Map<string, FlowStepResult>,
): unknown {
    const dot = ref.indexOf(".");
    if (dot !== -1) {
        const stepId = ref.substring(0, dot);
        const rest = ref.substring(dot + 1);
        const sr = stepResults.get(stepId);
        if (sr !== undefined) {
            if (rest === "text") return sr.text;
            if (rest === "data") return sr.data;
            // Handle nested property access: ${stepId.data.prop} or ${stepId.data.prop.nested}
            if (rest.startsWith("data.")) {
                let value: unknown = sr.data;
                for (const key of rest.substring(5).split(".")) {
                    if (
                        value === null ||
                        value === undefined ||
                        typeof value !== "object"
                    ) {
                        return undefined;
                    }
                    value = (value as Record<string, unknown>)[key];
                }
                return value;
            }
        }
        return undefined;
    }
    return flowParams[ref];
}

function resolveValue(
    value: unknown,
    flowParams: Record<string, unknown>,
    stepResults: Map<string, FlowStepResult>,
): unknown {
    if (typeof value === "string") {
        // Pure reference: entire value is a single ${...} — returns the typed value
        const pure = value.match(/^\$\{([^}]+)\}$/);
        if (pure) {
            return resolveRef(pure[1], flowParams, stepResults);
        }
        // Template string: interpolate ${...} occurrences into a string
        return value.replace(/\$\{([^}]+)\}/g, (_, ref) => {
            const resolved = resolveRef(ref, flowParams, stepResults);
            return resolved !== undefined ? String(resolved) : `\${${ref}}`;
        });
    }
    // Recursively resolve arrays (e.g. to: ["${recipient}"])
    if (Array.isArray(value)) {
        return value.map((item) => resolveValue(item, flowParams, stepResults));
    }
    // Recursively resolve plain objects (e.g. messageRef: { receivedDateTime: { dayRange: "${timePeriod}" } })
    if (typeof value === "object" && value !== null) {
        return Object.fromEntries(
            Object.entries(value as Record<string, unknown>).map(([k, v]) => [
                k,
                resolveValue(v, flowParams, stepResults),
            ]),
        );
    }
    return value;
}

function resolveParams(
    template: Record<string, unknown>,
    flowParams: Record<string, unknown>,
    stepResults: Map<string, FlowStepResult>,
): Record<string, unknown> {
    return Object.fromEntries(
        Object.entries(template).map(([k, v]) => [
            k,
            resolveValue(v, flowParams, stepResults),
        ]),
    );
}

// ── Script step execution ────────────────────────────────────────────────

const SCRIPT_PARAMETER_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const MAX_SCRIPT_ENV_LENGTH = 30_000;
const MAX_SCRIPT_EXECUTION_SECONDS = 600;

/**
 * PowerShell host for flow script steps. It is a constant: the step body,
 * parameter values and allowed command list arrive in environment variables,
 * so no value ever becomes PowerShell source text. Values are assigned with
 * Set-Variable rather than written as quoted literals.
 *
 * Before running the body it enforces `sandbox.allowedCmdlets` on the parsed
 * AST: every command must be a static name in the list, and constructs that
 * reach .NET or run code without naming a command (member invocation, type
 * literals, `&`/`.` invocation, function/type definitions, `using`, and
 * `#requires -Modules`) are refused. `allowedPaths` and `networkAccess` need
 * OS-level containment and are not enforced here.
 */
const SCRIPT_STEP_HOST = `
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$__taBody = [string]$env:TYPEAGENT_FLOW_SCRIPT
$__taAllowed = ConvertFrom-Json -InputObject ([string]$env:TYPEAGENT_FLOW_ALLOWED_COMMANDS)
$__taAllowed = @($__taAllowed)
$__taParams = ConvertFrom-Json -InputObject ([string]$env:TYPEAGENT_FLOW_PARAMETERS)
Remove-Item -Path Env:TYPEAGENT_FLOW_SCRIPT, Env:TYPEAGENT_FLOW_ALLOWED_COMMANDS, Env:TYPEAGENT_FLOW_PARAMETERS
$__taTokens = $null
$__taErrors = $null
$__taAst = [System.Management.Automation.Language.Parser]::ParseInput($__taBody, [ref]$__taTokens, [ref]$__taErrors)
if ($__taErrors.Count -gt 0) {
    [Console]::Error.WriteLine('Flow script policy denied execution (PARSE_ERROR).')
    exit 1
}
$__taViolations = [System.Collections.Generic.HashSet[string]]::new()
$__taDenied = @(
    [System.Management.Automation.Language.InvokeMemberExpressionAst],
    [System.Management.Automation.Language.TypeExpressionAst],
    [System.Management.Automation.Language.UsingStatementAst],
    [System.Management.Automation.Language.UsingExpressionAst],
    [System.Management.Automation.Language.FunctionDefinitionAst],
    [System.Management.Automation.Language.TypeDefinitionAst],
    [System.Management.Automation.Language.ConfigurationDefinitionAst]
)
[void]$__taAst.FindAll({
    param($node)
    foreach ($type in $__taDenied) {
        if ($node -is $type) {
            [void]$__taViolations.Add($type.Name)
            return $false
        }
    }
    if ($node -is [System.Management.Automation.Language.CommandAst]) {
        if ($node.InvocationOperator -ne [System.Management.Automation.Language.TokenKind]::Unknown) {
            [void]$__taViolations.Add('INVOCATION_OPERATOR')
            return $false
        }
        $name = $node.GetCommandName()
        if ([string]::IsNullOrWhiteSpace($name)) {
            [void]$__taViolations.Add('DYNAMIC_COMMAND')
        } elseif ($name -notin $__taAllowed) {
            [void]$__taViolations.Add('COMMAND_NOT_ALLOWED:' + $name)
        } elseif ($name -ieq 'ForEach-Object' -and @($node.CommandElements | Where-Object { $_ -is [System.Management.Automation.Language.ScriptBlockExpressionAst] }).Count -eq 0) {
            [void]$__taViolations.Add('FOREACH_MEMBER_MODE')
        }
    }
    return $false
}, $true)
$__taRequirements = $__taAst.ScriptRequirements
if ($null -ne $__taRequirements -and (@($__taRequirements.RequiredModules).Count -gt 0 -or @($__taRequirements.RequiredPSSnapIns).Count -gt 0)) {
    [void]$__taViolations.Add('REQUIRED_MODULE')
}
if ($__taViolations.Count -gt 0) {
    [Console]::Error.WriteLine('Flow script policy denied execution (' + [string]::Join(', ', $__taViolations) + ').')
    exit 1
}
foreach ($__taParam in @($__taParams.PSObject.Properties)) {
    Set-Variable -Name $__taParam.Name -Value ([string]$__taParam.Value)
}
$__taScript = [scriptblock]::Create($__taBody)
Remove-Variable -Name __taBody, __taAllowed, __taParams, __taTokens, __taErrors, __taAst, __taViolations, __taDenied, __taRequirements, __taParam -ErrorAction SilentlyContinue
$ErrorActionPreference = 'Continue'
. $__taScript
`;

export type ScriptStepLaunch = {
    args: string[];
    env: Record<string, string>;
    timeoutMs: number;
};

/**
 * Validate a script step and build its PowerShell launch. Throws when the
 * step can't be run safely: an invalid parameter name, a missing or
 * malformed command allowlist, or an out-of-range timeout.
 */
export function prepareScriptStepLaunch(
    step: ScriptStepDef,
    resolvedParams: Record<string, unknown>,
): ScriptStepLaunch {
    if (typeof step.body !== "string") {
        throw new Error("Script step body must be a string");
    }
    const allowed = step.sandbox?.allowedCmdlets;
    if (
        !Array.isArray(allowed) ||
        allowed.some((name) => typeof name !== "string")
    ) {
        throw new Error(
            "Script step sandbox must declare allowedCmdlets as a list of command names",
        );
    }
    const seconds = step.sandbox.maxExecutionTime;
    if (
        typeof seconds !== "number" ||
        !Number.isFinite(seconds) ||
        seconds <= 0 ||
        seconds > MAX_SCRIPT_EXECUTION_SECONDS
    ) {
        throw new Error(
            `Script step maxExecutionTime must be between 1 and ${MAX_SCRIPT_EXECUTION_SECONDS} seconds`,
        );
    }
    const values: Record<string, string> = {};
    for (const [name, value] of Object.entries(resolvedParams)) {
        if (!SCRIPT_PARAMETER_NAME.test(name) || name.startsWith("__ta")) {
            throw new Error(`Invalid script parameter name '${name}'`);
        }
        values[name] = String(value ?? "");
    }
    const env = {
        TYPEAGENT_FLOW_SCRIPT: step.body,
        TYPEAGENT_FLOW_PARAMETERS: JSON.stringify(values),
        TYPEAGENT_FLOW_ALLOWED_COMMANDS: JSON.stringify(allowed),
    };
    for (const [name, value] of Object.entries(env)) {
        if (value.length > MAX_SCRIPT_ENV_LENGTH) {
            throw new Error(`Script step ${name} exceeds the size limit`);
        }
    }
    return {
        args: [
            "-NoProfile",
            "-NonInteractive",
            "-OutputFormat",
            "Text",
            "-EncodedCommand",
            Buffer.from(SCRIPT_STEP_HOST, "utf16le").toString("base64"),
        ],
        env,
        timeoutMs: seconds * 1000,
    };
}

async function executeScriptStep(
    step: ScriptStepDef,
    resolvedParams: Record<string, unknown>,
): Promise<ActionResult> {
    if (process.platform !== "win32") {
        return createActionResultFromError(
            "Script execution is only supported on Windows",
        );
    }

    try {
        const launch = prepareScriptStepLaunch(step, resolvedParams);
        const { spawn } = await import("child_process");

        const result = await new Promise<{
            success: boolean;
            stdout: string;
            stderr: string;
        }>((resolve) => {
            const child = spawn("powershell", launch.args, {
                windowsHide: true,
                stdio: ["ignore", "pipe", "pipe"],
                env: { ...process.env, ...launch.env },
            });

            let stdout = "";
            let stderr = "";

            child.stdout.on("data", (d: Buffer) => {
                stdout += d.toString();
            });
            child.stderr.on("data", (d: Buffer) => {
                stderr += d.toString();
            });

            const timeout = setTimeout(() => {
                child.kill();
                resolve({
                    success: false,
                    stdout,
                    stderr: `Timed out after ${step.sandbox.maxExecutionTime}s`,
                });
            }, launch.timeoutMs);

            child.on("close", (code) => {
                clearTimeout(timeout);
                resolve({ success: code === 0, stdout, stderr });
            });

            child.on("error", (err) => {
                clearTimeout(timeout);
                resolve({ success: false, stdout, stderr: err.message });
            });
        });

        if (result.success) {
            return createActionResultFromTextDisplay(result.stdout.trim());
        } else {
            return createActionResultFromError(
                result.stderr || "Script execution failed",
            );
        }
    } catch (error) {
        return createActionResultFromError(
            `Script execution error: ${error instanceof Error ? error.message : String(error)}`,
        );
    }
}

// ── processFlow ──────────────────────────────────────────────────────────────

/**
 * Execute a registered flow program step-by-step.
 *
 * Runs entirely within the existing commandLock — each step calls executeAction()
 * directly (no re-entrant lock acquisition). Steps are sequential; each step's
 * result is available to subsequent steps via ${stepId.text} and ${stepId.data}.
 *
 * @param flowDef       The loaded flow definition (from manifest)
 * @param flowParams    Parameters from the matched flow action (genre, quantity, …)
 * @param context       The outer ActionContext (carries CommandHandlerContext)
 * @param actionIndex   The action index from the outer executeAction call
 */
export async function processFlow(
    flowDef: FlowDefinition,
    flowParams: Record<string, unknown>,
    context: ActionContext<CommandHandlerContext>,
    actionIndex: number,
): Promise<ActionResult> {
    // Apply parameter defaults for any values not supplied by the grammar match
    for (const [name, def] of Object.entries(flowDef.parameters)) {
        if (!(name in flowParams) && def.default !== undefined) {
            flowParams[name] = def.default;
        }
    }

    const stepResults = new Map<string, FlowStepResult>();
    let stepIndex = actionIndex + 1;

    for (const step of flowDef.steps) {
        const systemContext = context.sessionContext.agentContext;
        systemContext.currentAbortSignal?.throwIfAborted();
        const params = resolveParams(step.parameters, flowParams, stepResults);

        let result: ActionResult;

        if (step.type === "script") {
            if (getStructuredExecution(systemContext) !== undefined) {
                throw new Error(
                    "Structured flow script steps require a discoverable action contract",
                );
            }
            // Script step — execute via PowerShell runner
            displayStatus(
                `[flow:${flowDef.name}] ${step.id}: powershell script`,
                context,
            );

            result = await executeScriptStep(step, params);
        } else {
            // Action step — delegate to agent action execution
            displayStatus(
                `[flow:${flowDef.name}] ${step.id}: ${step.schemaName}.${step.actionName}`,
                context,
            );

            const action: FullAction = {
                schemaName: step.schemaName,
                actionName: step.actionName,
                parameters: params as ParamObjectType,
            };

            const [executableAction] = toExecutableActions([action]);
            if (getStructuredExecution(systemContext) !== undefined) {
                let observed: ActionResult | undefined;
                const error = await executeActions(
                    [executableAction],
                    undefined,
                    context,
                    (observedAction, actionResult) => {
                        if (observedAction === executableAction) {
                            observed = actionResult;
                        }
                    },
                    stepIndex,
                );
                result =
                    error !== undefined
                        ? createActionResultFromError(error.error)
                        : (observed ??
                          createActionResultFromError(
                              "Flow step was not executed",
                          ));
                if (
                    result.error === undefined &&
                    result.additionalActions !== undefined
                ) {
                    // Descendants already ran inside executeActions. Returning
                    // them from the flow would schedule them a second time.
                    const settled = { ...result };
                    delete settled.additionalActions;
                    result = settled;
                }
            } else {
                result = await executeAction(
                    executableAction,
                    context,
                    stepIndex,
                );
            }
        }

        const text = extractText(result);
        const data =
            getStructuredExecution(systemContext) !== undefined &&
            result.error === undefined &&
            result.resultValue !== undefined
                ? result.resultValue
                : (tryParseJson(text) ?? text);
        stepResults.set(step.id, { actionResult: result, text, data });

        if (result.error !== undefined) {
            return createActionResultFromError(
                `Flow '${flowDef.name}' failed at step '${step.id}': ${result.error}`,
            );
        }

        stepIndex++;
    }

    if (flowDef.steps.length === 0) {
        return createActionResultFromTextDisplay(
            `Flow '${flowDef.name}' has no steps.`,
        );
    }

    const lastStep = flowDef.steps[flowDef.steps.length - 1];
    return stepResults.get(lastStep.id)!.actionResult;
}
