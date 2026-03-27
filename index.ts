import { createOpenAI } from "@ai-sdk/openai";
import { DynamicWorkerExecutor, type DynamicWorkerExecutorOptions } from "@cloudflare/codemode";
import {
  aiTools,
  createCodeTool,
  resolveProvider as resolveCodeProvider,
  type CodeOutput,
} from "@cloudflare/codemode/ai";
import { WorkerEntrypoint } from "cloudflare:workers";
import { generateText, stepCountIs, tool } from "ai";
import { z } from "zod";

/**
 * Cloudflare Codemode demo backed by OpenAI.
 *
 * Flow:
 * 1. User submits a task.
 * 2. The model is forced to use the single `codemode` tool.
 * 3. Cloudflare Codemode writes JavaScript against the typed tool API.
 * 4. `DynamicWorkerExecutor` runs that code inside an isolated Worker sandbox.
 * 5. The page shows the generated program and its output side by side.
 */

type WorkerLoaderBinding = DynamicWorkerExecutorOptions["loader"];

interface Env {
  OPENAI_API_KEY?: string;
  OPENAI_KEY?: string;
  LOADER?: WorkerLoaderBinding;
}

interface FetchContext {
  exports: {
    OpenMeteoOutbound: (options: { props?: unknown }) => Fetcher;
  };
}

interface Email {
  id: string;
  from: string;
  subject: string;
  body: string;
}

interface CalendarEvent {
  title: string;
  date: string;
  attendees: string[];
}

interface TodoItem {
  id: string;
  task: string;
  priority: "high" | "medium" | "low";
}

interface SandboxExecution {
  code: string;
  result: unknown;
  error: string | null;
  durationMs: number;
  tokenEstimate?: TokenEstimate;
}

interface TokenEstimate {
  codemode: {
    input: number | null;
    output: number | null;
    total: number | null;
  };
  functionCalling: {
    low: number;
    high: number;
    toolCalls: number;
    modelRounds: number;
  };
}

const MODEL_ID = "gpt-4o";
const TOOL_TIMEOUT_MS = 15_000;
const DIRECT_TOOL_NAMES = [
  "getEmails",
  "sendEmail",
  "createCalendarEvent",
  "getCalendarEvents",
  "getTodos",
  "summariseText",
] as const;

const EMAIL_FIXTURES: Email[] = [
  { id: "e1", from: "boss@company.com", subject: "Q3 planning sync", body: "Let's meet Friday 28th at 10am to discuss Q3 goals." },
  { id: "e2", from: "boss@company.com", subject: "Budget review", body: "Can we do a budget review Monday 30th at 2pm?" },
  { id: "e3", from: "hr@company.com", subject: "All-hands", body: "All-hands Tuesday 31st at 11am in the auditorium." },
  { id: "e4", from: "newsletter@tech.io", subject: "This week in AI", body: "Top stories: Code Mode, GPT-5 rumours." },
  { id: "e5", from: "friend@gmail.com", subject: "Weekend plans", body: "Free Saturday evening? Dinner around 7?" },
];

const TODO_FIXTURES: TodoItem[] = [
  { id: "t1", task: "Review PR #42", priority: "high" },
  { id: "t2", task: "Write release notes", priority: "medium" },
  { id: "t3", task: "Update README", priority: "low" },
  { id: "t4", task: "Deploy to staging", priority: "high" },
];

const OPEN_METEO_ALLOWED_HOSTS = new Set([
  "api.open-meteo.com",
  "geocoding-api.open-meteo.com",
]);

export class OpenMeteoOutbound extends WorkerEntrypoint {
  override async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);

    if (!OPEN_METEO_ALLOWED_HOSTS.has(url.hostname)) {
      return new Response(
        `Blocked outbound request to ${url.hostname}. Only Open-Meteo weather and geocoding endpoints are allowed.`,
        { status: 403 }
      );
    }

    if (request.method !== "GET" && request.method !== "HEAD") {
      return new Response("Only GET and HEAD requests are allowed for outbound weather API calls.", {
        status: 405,
      });
    }

    const headers = new Headers(request.headers);
    headers.delete("authorization");
    headers.delete("cookie");

    return fetch(
      new Request(url.toString(), {
        method: request.method,
        headers,
      })
    );
  }
}

function createExecutor(env: Env, ctx: FetchContext): DynamicWorkerExecutor {
  if (!env.LOADER) {
    throw new Error("LOADER binding is not configured. Add a worker_loaders binding named LOADER to wrangler.jsonc.");
  }

  return new DynamicWorkerExecutor({
    loader: env.LOADER,
    timeout: TOOL_TIMEOUT_MS,
    globalOutbound: ctx.exports.OpenMeteoOutbound({ props: {} }),
  });
}

function createDemoTools() {
  return {
    getEmails: tool({
      description: "Fetch the newest inbox emails.",
      inputSchema: z.object({
        limit: z.number().int().min(1).describe("How many emails to return."),
      }),
      outputSchema: z.array(
        z.object({
          id: z.string(),
          from: z.string().email(),
          subject: z.string(),
          body: z.string(),
        })
      ),
      execute: async ({ limit }) => EMAIL_FIXTURES.slice(0, limit),
    }),
    sendEmail: tool({
      description: "Send an email.",
      inputSchema: z.object({
        to: z.string().email().describe("Recipient email address."),
        subject: z.string().min(1).describe("Email subject."),
        body: z.string().min(1).describe("Email body."),
      }),
      outputSchema: z.object({
        status: z.string(),
      }),
      execute: async ({ to, subject }) => ({
        status: `Email sent to ${to} with subject "${subject}"`,
      }),
    }),
    createCalendarEvent: tool({
      description: "Create a calendar event.",
      inputSchema: z.object({
        title: z.string().min(1).describe("Event title."),
        date: z.string().min(1).describe("Event date string."),
        attendees: z.array(z.string().email()).describe("Attendee email addresses."),
      }),
      outputSchema: z.object({
        id: z.string(),
        status: z.string(),
        title: z.string(),
        date: z.string(),
        attendees: z.array(z.string().email()),
      }),
      execute: async ({ title, date, attendees }) => ({
        id: `evt_${Math.random().toString(36).slice(2, 7)}`,
        status: "created",
        title,
        date,
        attendees,
      }),
    }),
    getCalendarEvents: tool({
      description: "List calendar events for a date.",
      inputSchema: z.object({
        date: z.string().min(1).describe("Date string to inspect."),
      }),
      outputSchema: z.array(
        z.object({
          title: z.string(),
          date: z.string(),
          attendees: z.array(z.string().email()),
        })
      ),
      execute: async ({ date }): Promise<CalendarEvent[]> => [
        { title: "Standup", date, attendees: ["team@company.com"] },
        { title: "Code review", date, attendees: ["dev@company.com"] },
      ],
    }),
    getTodos: tool({
      description: "Get the current todo list.",
      inputSchema: z.object({}),
      outputSchema: z.array(
        z.object({
          id: z.string(),
          task: z.string(),
          priority: z.enum(["high", "medium", "low"]),
        })
      ),
      execute: async (): Promise<TodoItem[]> => TODO_FIXTURES,
    }),
    summariseText: tool({
      description: "Summarise text into a short sentence.",
      inputSchema: z.object({
        text: z.string().min(1).describe("Text to summarise."),
      }),
      outputSchema: z.object({
        summary: z.string(),
      }),
      execute: async ({ text }) => {
        const words = text.split(/\s+/).slice(0, 20).join(" ");
        return { summary: words + (text.split(/\s+/).length > 20 ? "..." : "") };
      },
    }),
  };
}

function getApiKey(env: Env): string {
  const apiKey = env.OPENAI_API_KEY ?? env.OPENAI_KEY;

  if (!apiKey) {
    throw new Error(
      "OpenAI API key is not set.\n\nAdd it to your .dev.vars file:\nOPENAI_API_KEY=sk-...\n\nFor compatibility, OPENAI_KEY also works."
    );
  }

  return apiKey;
}

function formatUnknownError(error: unknown): string {
  if (error instanceof Error) {
    return error.message;
  }

  if (typeof error === "string") {
    return error;
  }

  try {
    return JSON.stringify(error, null, 2);
  } catch {
    return String(error);
  }
}

function getToolErrorDetails(
  steps: Awaited<ReturnType<typeof generateText<{ codemode: ReturnType<typeof createCodeTool> }>>>["steps"]
): { code: string; error: string } | null {
  const toolCall = steps
    .flatMap((step) => step.toolCalls)
    .find((call) => call.toolName === "codemode");

  const toolError = steps
    .flatMap((step) => step.content)
    .find(
      (
        part
      ): part is Extract<
        (typeof steps)[number]["content"][number],
        { type: "tool-error"; toolName: "codemode" }
      > => part.type === "tool-error" && "toolName" in part && part.toolName === "codemode"
    );

  if (!toolError) {
    return null;
  }

  const input = toolError.input as { code?: unknown } | undefined;
  const fallbackInput = toolCall?.input as { code?: unknown } | undefined;

  return {
    code:
      typeof input?.code === "string"
        ? input.code
        : typeof fallbackInput?.code === "string"
          ? fallbackInput.code
          : "",
    error: formatUnknownError(toolError.error),
  };
}

function countMatches(code: string, pattern: RegExp): number {
  return [...code.matchAll(pattern)].length;
}

function inferFunctionCallingToolCalls(code: string, result: unknown): number {
  const staticCalls =
    countMatches(code, /codemode\.summariseText\s*\(/g) +
    countMatches(code, /codemode\.getEmails\s*\(/g) +
    countMatches(code, /codemode\.getCalendarEvents\s*\(/g) +
    countMatches(code, /codemode\.getTodos\s*\(/g);

  const resultRecord = result && typeof result === "object" ? (result as Record<string, unknown>) : null;

  const sendEmailCalls = Array.isArray(resultRecord?.recipients)
    ? resultRecord.recipients.length
    : Math.max(1, countMatches(code, /codemode\.sendEmail\s*\(/g));

  const createCalendarCalls = typeof resultRecord?.eventsCreated === "number"
    ? resultRecord.eventsCreated
    : Array.isArray(resultRecord?.events)
      ? resultRecord.events.length
      : countMatches(code, /codemode\.createCalendarEvent\s*\(/g);

  return Math.max(1, staticCalls + sendEmailCalls + createCalendarCalls);
}

function estimateFunctionCallingTokens(
  codemodeUsage: { input: number | null; output: number | null; total: number | null },
  code: string,
  result: unknown
): TokenEstimate {
  const codemodeInput = codemodeUsage.input ?? Math.ceil((code.length + JSON.stringify(result ?? null).length) / 4);
  const codemodeOutput = codemodeUsage.output ?? Math.ceil(code.length / 4);
  const codemodeTotal = codemodeUsage.total ?? codemodeInput + codemodeOutput;
  const toolCalls = inferFunctionCallingToolCalls(code, result);
  const modelRounds = toolCalls + 1;

  // Estimate the extra token churn from repeatedly resending tool schemas,
  // prior messages, and tool results across multiple model turns.
  const low =
    codemodeTotal +
    Math.round(toolCalls * (codemodeInput * 0.4 + 90)) +
    Math.round(toolCalls * 35);
  const high =
    codemodeTotal +
    Math.round(toolCalls * (codemodeInput * 0.85 + 180)) +
    Math.round(toolCalls * 80);

  return {
    codemode: codemodeUsage,
    functionCalling: {
      low,
      high,
      toolCalls,
      modelRounds,
    },
  };
}

function formatTokenCount(value: number | null): string {
  if (value == null) {
    return "Unavailable";
  }

  return `${value.toLocaleString()} tokens`;
}

function formatTokenRange(low: number, high: number): string {
  if (low === high) {
    return `${low.toLocaleString()} tokens`;
  }

  return `${low.toLocaleString()}-${high.toLocaleString()} tokens`;
}

function formatSavings(tokenEstimate: TokenEstimate): string {
  const codemodeTotal = tokenEstimate.codemode.total;
  if (codemodeTotal == null || tokenEstimate.functionCalling.high <= 0) {
    return "Unavailable";
  }

  const lowSavings = Math.max(
    0,
    Math.round((1 - codemodeTotal / tokenEstimate.functionCalling.low) * 100)
  );
  const highSavings = Math.max(
    0,
    Math.round((1 - codemodeTotal / tokenEstimate.functionCalling.high) * 100)
  );

  return `${lowSavings}-${highSavings}% fewer orchestration tokens`;
}

async function runTaskWithCodeMode(task: string, env: Env, ctx: FetchContext): Promise<SandboxExecution> {
  const startedAt = Date.now();
  const apiKey = getApiKey(env);
  const executor = createExecutor(env, ctx);
  const tools = createDemoTools();
  const codemode = createCodeTool({
    tools,
    executor,
    description:
      "Execute JavaScript in Cloudflare Codemode to solve the user's task.\n\nAvailable APIs:\n{{types}}\n\nThe sandbox also allows outbound HTTP only to Open-Meteo's no-key endpoints:\n- https://geocoding-api.open-meteo.com/v1/search?name=City&count=1\n- https://api.open-meteo.com/v1/forecast?latitude=...&longitude=...&current=temperature_2m,weather_code\n\nUse fetch() for live weather lookups. No API keys are needed. All other outbound HTTP is blocked.\n\nWrite a single async arrow function in JavaScript. Keep it short, use only the typed APIs above plus the allowed fetch() endpoints, pay close attention to each tool's return type, and return a JSON-serializable object or array.",
  });
  const openai = createOpenAI({ apiKey });

  const result = await generateText({
    model: openai(MODEL_ID),
    system:
      "You are a Cloudflare Codemode assistant. Always solve the task by calling the codemode tool exactly once. Use concise JavaScript, prefer structured return values, respect the exact tool input and output types, and do not answer in prose outside the tool call. For live weather, use fetch() with Open-Meteo's geocoding and forecast endpoints; no API keys are needed and every other outbound host is blocked.",
    prompt: task,
    tools: { codemode },
    toolChoice: { type: "tool", toolName: "codemode" },
    stopWhen: stepCountIs(1),
    temperature: 0,
    maxOutputTokens: 1200,
  });

  const toolResult = result.toolResults.find(
    (entry) => entry.type === "tool-result" && entry.toolName === "codemode"
  );

  if (toolResult) {
    const output = toolResult.output as CodeOutput;
    const resultWithLogs =
      output.logs && output.logs.length > 0
        ? {
            output: output.result ?? null,
            logs: output.logs,
          }
        : output.result ?? null;
    const tokenEstimate = estimateFunctionCallingTokens(
      {
        input: result.usage.inputTokens ?? null,
        output: result.usage.outputTokens ?? null,
        total: result.usage.totalTokens ?? null,
      },
      output.code,
      output.result ?? null
    );

    return {
      code: output.code,
      result: resultWithLogs,
      error: null,
      durationMs: Date.now() - startedAt,
      tokenEstimate,
    };
  }

  const toolError = getToolErrorDetails(result.steps);
  if (toolError) {
    return {
      code: toolError.code,
      result: null,
      error: toolError.error,
      durationMs: Date.now() - startedAt,
    };
  }

  throw new Error("Codemode did not return an execution result.");
}

function indentCode(code: string, spaces: number): string {
  const prefix = " ".repeat(spaces);
  return code
    .split("\n")
    .map((line) => `${prefix}${line}`)
    .join("\n");
}

function buildDirectExecutionProgram(code: string): string {
  const trimmed = code.trim();
  const looksLikeAsyncArrow = /^async\s*\([^)]*\)\s*=>/.test(trimmed);

  if (looksLikeAsyncArrow) {
    return trimmed;
  }

  return `async () => {
  const getEmails = (input) => codemode.getEmails(input);
  const sendEmail = (to, subject, body) =>
    typeof to === "object" && to !== null
      ? codemode.sendEmail(to)
      : codemode.sendEmail({ to, subject, body });
  const createCalendarEvent = (input) => codemode.createCalendarEvent(input);
  const getCalendarEvents = (date) =>
    typeof date === "string"
      ? codemode.getCalendarEvents({ date })
      : codemode.getCalendarEvents(date);
  const getTodos = () => codemode.getTodos({});
  const summariseText = (text) =>
    typeof text === "string"
      ? codemode.summariseText({ text })
      : codemode.summariseText(text);
${indentCode(trimmed, 2)}
}`;
}

async function executeInSandbox(env: Env, ctx: FetchContext, code: string): Promise<SandboxExecution> {
  const startedAt = Date.now();

  try {
    const executor = createExecutor(env, ctx);
    const resolvedProvider = resolveCodeProvider(aiTools(createDemoTools()));
    const execution = await executor.execute(buildDirectExecutionProgram(code), [resolvedProvider]);

    if (execution.error) {
      return {
        code,
        result: null,
        error: execution.logs?.length
          ? `${execution.error}\n\nConsole output:\n${execution.logs.join("\n")}`
          : execution.error,
        durationMs: Date.now() - startedAt,
      };
    }

    return {
      code,
      result:
        execution.logs && execution.logs.length > 0
          ? { output: execution.result ?? null, logs: execution.logs }
          : execution.result ?? null,
      error: null,
      durationMs: Date.now() - startedAt,
    };
  } catch (error) {
    return {
      code,
      result: null,
      error: formatUnknownError(error),
      durationMs: Date.now() - startedAt,
    };
  }
}

function landingPage() {
  return html(`
    <div class="hero">
      <h1>Cloudflare Codemode live demo</h1>
      <p class="sub">Type any task below. The model will be forced to use <strong>Cloudflare Codemode</strong>, which writes a JavaScript program against your typed tools and runs it inside an isolated Dynamic Worker.</p>
    </div>

    <div class="tools-box">
      <div class="tools-label">Available tools</div>
      <div class="tools-grid">
        ${DIRECT_TOOL_NAMES.map((toolName) => `<span class="tool-chip">${toolName}</span>`).join("")}
      </div>
    </div>

    <form method="POST" action="/run">
      <textarea name="task" placeholder="e.g. Get my last 5 emails, find the ones from boss@company.com, and create calendar events for any meetings mentioned" rows="4"></textarea>
      <button type="submit">Run with Codemode</button>
    </form>

    <div class="examples-label">Or skip the model and test the Codemode sandbox directly:</div>
    <p class="hint">Use plain JavaScript only. The tool helpers are pre-bound here, and direct sandbox code can also call Open-Meteo with <code>fetch()</code>. Outbound HTTP is limited to Open-Meteo weather and geocoding endpoints.</p>
    <form method="POST" action="/run-direct">
      <textarea name="code" placeholder="const geo = await fetch('https://geocoding-api.open-meteo.com/v1/search?name=Mumbai&count=1').then((r) => r.json());&#10;const place = geo.results?.[0];&#10;if (!place) throw new Error('City not found');&#10;const forecastUrl = 'https://api.open-meteo.com/v1/forecast?latitude=' + place.latitude + '&longitude=' + place.longitude + '&current=temperature_2m,weather_code';&#10;const weather = await fetch(forecastUrl).then((r) => r.json());&#10;return { city: place.name, current: weather.current };" rows="7"></textarea>
      <button type="submit" class="secondary">Run code directly</button>
    </form>

    <div class="examples-label">Try these:</div>
    <div class="examples">
      ${[
        "Get my last 5 emails and summarise each one",
        "Get todos, find high priority ones, then send an email to boss@company.com listing them",
        "Look up the live weather in Mumbai and Tokyo using Open-Meteo, then create a calendar event called 'Travel planning' for 2026-04-01",
        "Get my last 3 emails from boss@company.com and create calendar events for any meetings",
      ].map((example) => `<button class="ex-btn" onclick="document.querySelector('textarea').value=this.dataset.v" data-v="${example}">${example}</button>`).join("")}
    </div>
  `);
}

function resultPage(
  task: string,
  code: string,
  result: unknown,
  error: string | null,
  durationMs: number,
  tokenEstimate?: TokenEstimate,
  codeLabel = "1 - Cloudflare Codemode generated this program",
  approach = "One model call -> one Codemode tool call -> one Dynamic Worker execution"
) {
  const resultJson = JSON.stringify(result, null, 2);
  return html(`
    <div class="hero">
      <h1>Cloudflare Codemode result</h1>
      <a href="/" class="back">← try another task</a>
    </div>

    <div class="task-box">
      <div class="task-label">Task</div>
      <div class="task-text">${esc(task)}</div>
    </div>

    <div class="grid">
      <div class="card">
        <div class="card-title green">${esc(codeLabel)}</div>
        <pre class="code">${esc(code)}</pre>
      </div>
      <div class="card">
        <div class="card-title ${error ? "red" : "green"}">2 - Dynamic Worker executed it in ${durationMs}ms</div>
        ${error
          ? `<pre class="code error">Error:\n${esc(error)}</pre>`
          : `<pre class="code">${esc(resultJson)}</pre>`}
      </div>
    </div>

    <div class="summary-box">
      <div class="sum-item"><span class="sum-label">Approach</span><span class="sum-val">${esc(approach)}</span></div>
      <div class="sum-item"><span class="sum-label">Sandbox time</span><span class="sum-val">${durationMs}ms</span></div>
      <div class="sum-item"><span class="sum-label">Model</span><span class="sum-val">${MODEL_ID}</span></div>
      ${tokenEstimate
        ? `<div class="sum-item"><span class="sum-label">Codemode tokens</span><span class="sum-val">${esc(formatTokenCount(tokenEstimate.codemode.total))}</span></div>
      <div class="sum-item"><span class="sum-label">Function-calling estimate</span><span class="sum-val">${esc(formatTokenRange(tokenEstimate.functionCalling.low, tokenEstimate.functionCalling.high))}</span></div>
      <div class="sum-item"><span class="sum-label">Assumed FC rounds</span><span class="sum-val">${tokenEstimate.functionCalling.modelRounds} model rounds / ${tokenEstimate.functionCalling.toolCalls} tool calls</span></div>
      <div class="sum-item"><span class="sum-label">Estimated savings</span><span class="sum-val green-val">${esc(formatSavings(tokenEstimate))}</span></div>`
        : ""}
      <div class="sum-item"><span class="sum-label">Status</span><span class="sum-val ${error ? "red-val" : "green-val"}">${error ? "Error" : "Success"}</span></div>
    </div>
  `);
}

function errorPage(message: string) {
  return html(`
    <div class="hero"><h1>Cloudflare Codemode error</h1><a href="/" class="back">← back</a></div>
    <div class="card"><div class="card-title red">Something went wrong</div>
    <pre class="code error">${esc(message)}</pre></div>
  `);
}

function html(body: string) {
  return `<!DOCTYPE html><html lang="en"><head>
<meta charset="UTF-8"/><meta name="viewport" content="width=device-width,initial-scale=1"/>
<title>Cloudflare Codemode Demo</title>
<style>
*,*::before,*::after{box-sizing:border-box;margin:0;padding:0}
body{font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;background:#0d1117;color:#c9d1d9;min-height:100vh;padding:2rem 1rem;max-width:960px;margin:0 auto}
h1{font-size:1.4rem;font-weight:600;color:#f0f6fc;margin-bottom:.25rem}
.sub{font-size:.875rem;color:#8b949e;margin-bottom:1.5rem;line-height:1.6}
.sub strong{color:#c9d1d9}
.hero{margin-bottom:1.5rem}
.back{font-size:.8rem;color:#58a6ff;text-decoration:none}
.back:hover{text-decoration:underline}
.tools-box{background:#161b22;border:1px solid #30363d;border-radius:8px;padding:1rem 1.25rem;margin-bottom:1.25rem}
.tools-label{font-size:.7rem;font-weight:600;text-transform:uppercase;letter-spacing:.06em;color:#8b949e;margin-bottom:.6rem}
.tools-grid{display:flex;flex-wrap:wrap;gap:.4rem}
.tool-chip{font-family:"SF Mono","Fira Code",monospace;font-size:.75rem;background:#21262d;border:1px solid #30363d;border-radius:20px;padding:2px 10px;color:#d2a8ff}
.hint{font-size:.78rem;color:#8b949e;margin:-.15rem 0 .65rem;line-height:1.5}
.hint code{font-family:"SF Mono","Fira Code",monospace}
form{display:flex;flex-direction:column;gap:.75rem;margin-bottom:1.25rem}
textarea{background:#161b22;border:1px solid #30363d;border-radius:8px;color:#c9d1d9;font-size:.9rem;padding:.75rem;resize:vertical;line-height:1.5}
textarea:focus{outline:2px solid #58a6ff;border-color:transparent}
button[type=submit]{background:#238636;color:#fff;border:none;border-radius:6px;padding:.6rem 1.5rem;font-size:.9rem;font-weight:500;cursor:pointer;align-self:flex-start}
button[type=submit]:hover{background:#2ea043}
button.secondary{background:#1f6feb}
button.secondary:hover{background:#388bfd}
.examples-label{font-size:.75rem;color:#8b949e;margin-bottom:.5rem}
.examples{display:flex;flex-direction:column;gap:.4rem;margin-bottom:2rem}
.ex-btn{background:#161b22;border:1px solid #30363d;border-radius:6px;color:#8b949e;font-size:.78rem;padding:.4rem .75rem;cursor:pointer;text-align:left}
.ex-btn:hover{border-color:#58a6ff;color:#58a6ff}
.task-box{background:#161b22;border:1px solid #30363d;border-radius:8px;padding:1rem 1.25rem;margin-bottom:1.25rem}
.task-label{font-size:.7rem;font-weight:600;text-transform:uppercase;letter-spacing:.06em;color:#8b949e;margin-bottom:.4rem}
.task-text{font-size:.9rem;color:#f0f6fc;line-height:1.5}
.grid{display:grid;grid-template-columns:1fr 1fr;gap:1.25rem;margin-bottom:1.25rem}
@media(max-width:650px){.grid{grid-template-columns:1fr}}
.card{background:#161b22;border:1px solid #30363d;border-radius:10px;padding:1.25rem;overflow:hidden}
.card-title{font-size:.75rem;font-weight:600;margin-bottom:.75rem;letter-spacing:.02em}
.green{color:#56d364}.red{color:#f97583}
.code{font-family:"SF Mono","Fira Code",monospace;font-size:.78rem;line-height:1.7;color:#e6edf3;white-space:pre-wrap;word-break:break-word;overflow-x:auto}
.error{color:#f97583}
.summary-box{background:#161b22;border:1px solid #30363d;border-radius:10px;padding:1.25rem;display:flex;flex-direction:column;gap:.6rem}
.sum-item{display:flex;gap:.75rem;align-items:baseline;font-size:.85rem}
.sum-label{color:#8b949e;min-width:120px;font-size:.78rem}
.sum-val{color:#c9d1d9}
.green-val{color:#56d364}.red-val{color:#f97583}
</style></head><body>${body}</body></html>`;
}

function esc(s: string) {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

export default {
  async fetch(request: Request, env: Env, ctx: FetchContext): Promise<Response> {
    const url = new URL(request.url);

    if (request.method === "GET" && url.pathname === "/") {
      return new Response(landingPage(), { headers: { "Content-Type": "text/html;charset=UTF-8" } });
    }

    if (request.method === "POST" && url.pathname === "/run") {
      let task = "";

      try {
        const formData = await request.formData();
        task = (formData.get("task") as string | null)?.trim() ?? "";
        if (!task) {
          throw new Error("Task is empty.");
        }

        const { code, result, error, durationMs, tokenEstimate } = await runTaskWithCodeMode(task, env, ctx);

        return new Response(resultPage(task, code, result, error, durationMs, tokenEstimate), {
          headers: { "Content-Type": "text/html;charset=UTF-8" },
        });
      } catch (error) {
        return new Response(errorPage(formatUnknownError(error)), {
          headers: { "Content-Type": "text/html;charset=UTF-8" },
        });
      }
    }

    if (request.method === "POST" && url.pathname === "/run-direct") {
      try {
        const formData = await request.formData();
        const code = (formData.get("code") as string | null)?.trim() ?? "";
        if (!code) {
          throw new Error("Code is empty.");
        }

        const { result, error, durationMs } = await executeInSandbox(env, ctx, code);

        return new Response(
          resultPage(
            "Direct sandbox execution",
            code,
            result,
            error,
            durationMs,
            undefined,
            "1 - You supplied this program",
            "Direct code submission -> one Dynamic Worker execution"
          ),
          {
            headers: { "Content-Type": "text/html;charset=UTF-8" },
          }
        );
      } catch (error) {
        return new Response(errorPage(formatUnknownError(error)), {
          headers: { "Content-Type": "text/html;charset=UTF-8" },
        });
      }
    }

    return new Response("Not found", { status: 404 });
  },
};
