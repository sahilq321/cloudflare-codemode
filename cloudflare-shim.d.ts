declare interface Fetcher {
  fetch(input: Request | string | URL, init?: RequestInit): Promise<Response>;
}

declare module "cloudflare:workers" {
  export class WorkerEntrypoint {
    constructor(ctx?: unknown, env?: unknown);
    fetch?(request: Request): Promise<Response>;
  }
}
