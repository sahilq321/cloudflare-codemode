# Cloudflare Codemode Demo Flow

```mermaid
flowchart TD
    A[HTTP Request] --> B{Method + Path}

    B -->|GET /| C[landingPage()]
    C --> D[HTML response]

    B -->|POST /run| E[Parse task from formData]
    E --> F[runTaskWithCodeMode(task, env, ctx)]
    F --> G[getApiKey]
    F --> H[createExecutor]
    F --> I[createDemoTools]
    F --> J[createCodeTool + createOpenAI]
    J --> K[generateText toolChoice=codemode]
    K --> L{codemode tool-result?}
    L -->|yes| M[estimateFunctionCallingTokens]
    M --> N[resultPage(...tokenEstimate)]
    L -->|no| O[getToolErrorDetails]
    O --> P{tool-error found?}
    P -->|yes| N
    P -->|no| Q[throw Error]
    Q --> R[errorPage]
    N --> D
    R --> D

    B -->|POST /run-direct| S[Parse code from formData]
    S --> T[executeInSandbox(env, ctx, code)]
    T --> U[buildDirectExecutionProgram]
    U --> V[indentCode]
    T --> W[executor.execute(program, providers)]
    W --> X{execution.error?}
    X -->|yes| Y[Return error + logs]
    X -->|no| Z[Return result + logs]
    Y --> AA[resultPage direct mode]
    Z --> AA
    AA --> D

    B -->|other| AB[404 Not found]
```

## Notes

- `OpenMeteoOutbound.fetch()` is the outbound guard: only Open-Meteo hosts and only `GET`/`HEAD` are allowed.
- `createDemoTools()` defines typed mock business tools (`getEmails`, `sendEmail`, `createCalendarEvent`, etc.).
- `/run` forces one LLM call and one `codemode` tool call; `/run-direct` skips the model and runs your JS directly in the same sandbox model.
