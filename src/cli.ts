/**
 * MCP CLI — call the AlertD MCP server from the command line.
 *
 * Usage:
 *   bun run mcp login                        # authenticate and save token
 *   bun run mcp "what is in my aws"
 *   bun run mcp --url http://localhost:1776 "list my EC2 instances"
 *   bun run mcp --tool aws_discovery "find all VPCs"
 */
import { createServer } from 'http';
import { readFileSync, writeFileSync, existsSync } from 'fs';
import { resolve, basename } from 'path';
import { createHash, randomBytes } from 'crypto';
import { exec, spawnSync } from 'child_process';
import { createInterface } from 'readline';
import { connect } from 'net';

const MCP_PROTOCOL_VERSION = '2025-11-25';

const ROOT = process.cwd();
const ENV_LOCAL = resolve(ROOT, '.env.local');

// --- env helpers -----------------------------------------------------------

/** Read .env and .env.local without triggering SOPS or DB connections. */
function loadLocalEnv(): void {
    for (const file of ['.env', '.env.local']) {
        try {
            const content = readFileSync(resolve(ROOT, file), 'utf-8');
            for (const line of content.split('\n')) {
                const trimmed = line.trim();
                if (!trimmed || trimmed.startsWith('#')) continue;
                const eq = trimmed.indexOf('=');
                if (eq === -1) continue;
                const key = trimmed.slice(0, eq).trim();
                const val = trimmed
                    .slice(eq + 1)
                    .trim()
                    .replace(/^["']|["']$/g, '');
                if (!(key in process.env)) process.env[key] = val;
            }
        } catch {
            // file not found — ok
        }
    }
}

/** Remove a key from .env.local. No-op if the key isn't present. */
function removeEnvLocal(key: string): void {
    if (!existsSync(ENV_LOCAL)) return;
    const lines = readFileSync(ENV_LOCAL, 'utf-8').split('\n');
    const filtered = lines.filter((l) => !l.trimStart().startsWith(`${key}=`));
    writeFileSync(ENV_LOCAL, filtered.join('\n'));
}

/**
 * Set or update a key in .env.local.
 * Creates the file if it doesn't exist; updates the line if the key is present.
 */
function setEnvLocal(key: string, value: string): void {
    let content = '';
    if (existsSync(ENV_LOCAL)) {
        content = readFileSync(ENV_LOCAL, 'utf-8');
    }

    const lines = content.split('\n');
    const idx = lines.findIndex((l) => l.trimStart().startsWith(`${key}=`));
    if (idx !== -1) {
        lines[idx] = `${key}=${value}`;
    } else {
        // Append, ensuring a trailing newline before it
        if (content && !content.endsWith('\n')) lines.push('');
        lines.push(`${key}=${value}`);
    }

    writeFileSync(ENV_LOCAL, lines.join('\n'));
}

// --- Local Docker container management -------------------------------------

const CONTAINER_NAME = 'alertd-mcp';
const IMAGE_NAME = 'alertd-mcp:dev';
const LOCAL_PORT = 1776;
const PGDATA_VOLUME = 'alertd-mcp-pgdata';

function dockerRun(args: string[]): { code: number; stdout: string; stderr: string } {
    const r = spawnSync('docker', args, { encoding: 'utf-8' });
    return {
        code: r.status ?? -1,
        stdout: (r.stdout ?? '').trim(),
        stderr: (r.stderr ?? '').trim(),
    };
}

/** TCP probe localhost:port; resolve when connectable, reject after timeout. */
function waitForPort(port: number, timeoutMs = 30_000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    return new Promise((resolveFn, rejectFn) => {
        const attempt = (): void => {
            const sock = connect(port, '127.0.0.1');
            sock.once('connect', () => {
                sock.destroy();
                resolveFn();
            });
            sock.once('error', () => {
                sock.destroy();
                if (Date.now() > deadline) {
                    rejectFn(new Error(`Container did not open port ${port} within ${timeoutMs}ms`));
                    return;
                }
                setTimeout(attempt, 1000);
            });
        };
        attempt();
    });
}

function checkDockerAvailable(): void {
    const docker = spawnSync('docker', ['version'], { encoding: 'utf-8' });
    if (docker.status !== 0) {
        throw new Error(
            'docker is not available. Install Docker Desktop and ensure it is running.',
        );
    }
}

/**
 * Create the alertd-mcp container with admin credentials baked into env.
 * Called from setup() on first run — the admin info is consumed by the
 * server-side onboarding flow to create the admin user, then lives in
 * the container's database. No need to persist it on the host.
 */
function createContainer(admin: { email: string; name?: string; password: string }): void {
    checkDockerAvailable();
    const args = [
        'run', '-d',
        '--name', CONTAINER_NAME,
        '--restart', 'unless-stopped',
        '-p', `${LOCAL_PORT}:${LOCAL_PORT}`,
        '-v', `${PGDATA_VOLUME}:/var/lib/postgresql/data`,
        '-e', `ADMIN_USER_EMAIL=${admin.email}`,
        '-e', `ADMIN_USER_PASSWORD=${admin.password}`,
    ];
    if (admin.name) args.push('-e', `ADMIN_USER_NAME=${admin.name}`);
    args.push(IMAGE_NAME);

    process.stderr.write(`Creating container ${CONTAINER_NAME} from ${IMAGE_NAME}...\n`);
    const run = dockerRun(args);
    if (run.code !== 0) {
        const hint = run.stderr.includes('Unable to find image')
            ? `\nBuild it first: cd /Users/adrian/projects/alertd-core && docker build -f docker/mcp/Dockerfile -t ${IMAGE_NAME} .`
            : '';
        throw new Error(`docker run failed: ${run.stderr}${hint}`);
    }
}

/**
 * Ensure the alertd-mcp container is running. Only handles two cases:
 *   - Running: noop (just probe the port).
 *   - Stopped: docker start.
 * If the container doesn't exist, fail loudly — creating it requires admin
 * credentials, which only setup() collects.
 */
async function ensureDockerContainer(): Promise<void> {
    checkDockerAvailable();
    const inspect = dockerRun(['inspect', '-f', '{{.State.Running}}', CONTAINER_NAME]);

    if (inspect.code === 0 && inspect.stdout === 'true') {
        await waitForPort(LOCAL_PORT);
        return;
    }

    if (inspect.code === 0 && inspect.stdout === 'false') {
        process.stderr.write(`Starting container ${CONTAINER_NAME}...\n`);
        const start = dockerRun(['start', CONTAINER_NAME]);
        if (start.code !== 0) throw new Error(`docker start failed: ${start.stderr}`);
    } else {
        throw new Error(
            `Container ${CONTAINER_NAME} does not exist. Run \`bun run mcp setup\` to create it.`,
        );
    }

    process.stderr.write(`Waiting for ${CONTAINER_NAME} on :${LOCAL_PORT}...\n`);
    await waitForPort(LOCAL_PORT);
}

/**
 * Fetch a fresh AWS federation token. Returns the raw JSON blob from
 * `aws sts get-federation-token`, suitable for forwarding as an HTTP header.
 */
function getFederationToken(): string {
    const r = spawnSync(
        'aws',
        ['sts', 'get-federation-token', '--name', 'alertd-mcp-local', '--duration-seconds', '3600', '--output', 'json'],
        { encoding: 'utf-8' },
    );
    if (r.status !== 0) {
        throw new Error(`aws sts get-federation-token failed: ${(r.stderr ?? '').trim()}`);
    }
    const blob = (r.stdout ?? '').trim();
    let parsed: any;
    try {
        parsed = JSON.parse(blob);
    } catch {
        throw new Error('aws sts get-federation-token did not return JSON');
    }
    if (!parsed?.Credentials?.AccessKeyId) {
        throw new Error('aws sts get-federation-token returned no Credentials');
    }
    return blob;
}

function isLocalUrl(url: string | undefined): boolean {
    if (!url) return true;
    try {
        const host = new URL(url).hostname;
        return host === 'localhost' || host === '127.0.0.1';
    } catch {
        return false;
    }
}

// --- OAuth PKCE helpers ----------------------------------------------------

function base64url(buf: Buffer): string {
    return buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=/g, '');
}

function generatePkce(): { verifier: string; challenge: string } {
    const verifier = base64url(randomBytes(32));
    const challenge = base64url(createHash('sha256').update(verifier).digest());
    return { verifier, challenge };
}

/**
 * Start a one-shot HTTP server on a random port.
 * Resolves with the first request's URL search params, then shuts down.
 */
function waitForCallback(port: number): Promise<URLSearchParams> {
    return new Promise((resolve, reject) => {
        const server = createServer((req, res) => {
            const params = new URL(
                req.url ?? '/',
                `http://localhost:${port}`,
            ).searchParams;

            res.writeHead(200, { 'Content-Type': 'text/html' });
            res.end(
                '<html><body><h2>Login successful — you can close this tab.</h2></body></html>',
            );

            server.close();

            if (params.get('error')) {
                reject(new Error(`OAuth error: ${params.get('error_description') ?? params.get('error')}`));
            } else {
                resolve(params);
            }
        });

        server.on('error', reject);
        server.listen(port);
    });
}

/** Pick a random port in 10000–19999 range. */
function randomPort(): number {
    return 10000 + Math.floor(Math.random() * 10000);
}

function openBrowser(url: string): void {
    exec(`open ${JSON.stringify(url)}`);
}

function prompt(question: string): Promise<string> {
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    return new Promise((resolve) => {
        rl.question(question, (answer) => {
            rl.close();
            resolve(answer.trim());
        });
    });
}

// --- OAuth login flow -------------------------------------------------------

/**
 * Run the OAuth PKCE login flow.
 * If serverUrl is not provided, prompts the user for it and saves it to .env.local.
 * Always fetches a fresh token (clears any existing MCP_TOKEN first).
 */
async function login(serverUrl: string | undefined): Promise<string> {
    if (!serverUrl) {
        const saved = process.env.MCP_SERVER_URL;
        const input = await prompt(
            `AlertD server URL${saved ? ` [${saved}]` : ' (e.g. https://alertd.yourorg.com)'}: `,
        );
        serverUrl = input || saved || 'http://localhost:1776';
        setEnvLocal('MCP_SERVER_URL', serverUrl);
        process.env.MCP_SERVER_URL = serverUrl;
    }

    const port = randomPort();
    const redirectUri = `http://localhost:${port}/callback`;
    const { verifier, challenge } = generatePkce();
    const state = base64url(randomBytes(16));

    const authorizeUrl = new URL(`${serverUrl}/oauth/authorize`);
    authorizeUrl.searchParams.set('response_type', 'code');
    authorizeUrl.searchParams.set('redirect_uri', redirectUri);
    authorizeUrl.searchParams.set('code_challenge', challenge);
    authorizeUrl.searchParams.set('code_challenge_method', 'S256');
    authorizeUrl.searchParams.set('state', state);

    console.log(`\nOpening browser for login...`);
    console.log(`If it doesn't open, visit:\n  ${authorizeUrl}\n`);

    const callbackPromise = waitForCallback(port);
    openBrowser(authorizeUrl.toString());

    const params = await callbackPromise;

    if (params.get('state') !== state) {
        throw new Error('OAuth state mismatch — possible CSRF');
    }

    const code = params.get('code');
    if (!code) throw new Error('No code in callback');

    // Exchange code for token
    const tokenRes = await fetch(`${serverUrl}/oauth/token`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
            grant_type: 'authorization_code',
            code,
            redirect_uri: redirectUri,
            code_verifier: verifier,
        }).toString(),
    });

    if (!tokenRes.ok) {
        const body = await tokenRes.text().catch(() => '');
        throw new Error(`Token exchange failed (${tokenRes.status}): ${body}`);
    }

    const { access_token } = (await tokenRes.json()) as { access_token: string };

    setEnvLocal('MCP_TOKEN', access_token);
    process.env.MCP_TOKEN = access_token;
    console.log(`Token saved to .env.local\n`);
    return access_token;
}

// --- MCP RPC ---------------------------------------------------------------

interface McpRpcRequest {
    jsonrpc: '2.0';
    method: string;
    params?: any;
    id: string;
}

interface ProgressParams {
    progressToken: string | number;
    progress: number;
    total?: number;
    message?: string;
}

async function mcpRpc(
    baseUrl: string,
    token: string,
    method: string,
    params: any,
    sessionId: string | null,
    opts: {
        stream?: boolean;
        onProgress?: (params: ProgressParams) => void;
        federationToken?: string;
    } = {},
): Promise<{ result?: any; error?: any; sessionId?: string }> {
    const id = crypto.randomUUID();
    const progressToken = opts.stream ? crypto.randomUUID() : undefined;

    if (progressToken && params) {
        params._meta = { progressToken };
    }

    const body: McpRpcRequest = { jsonrpc: '2.0', method, params, id };

    const headers: Record<string, string> = {
        'Content-Type': 'application/json',
        'MCP-Protocol-Version': MCP_PROTOCOL_VERSION,
        Authorization: `Bearer ${token}`,
    };
    if (sessionId) headers['MCP-Session-Id'] = sessionId;
    if (opts.stream) headers['Accept'] = 'text/event-stream';
    if (opts.federationToken) headers['X-AlertD-Federation-Token'] = opts.federationToken;

    const res = await fetch(`${baseUrl}/mcp`, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
    });

    if (!res.ok) {
        const text = await res.text().catch(() => `HTTP ${res.status}`);
        const err = new Error(`MCP request failed (${res.status}): ${text}`) as Error & { status: number };
        err.status = res.status;
        throw err;
    }

    const returnedSessionId = res.headers.get('MCP-Session-Id') ?? undefined;

    if (
        opts.stream &&
        res.headers.get('content-type')?.includes('text/event-stream')
    ) {
        const reader = res.body!.getReader();
        const decoder = new TextDecoder();
        let buffer = '';
        let finalResult: any = null;

        while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            buffer += decoder.decode(value, { stream: true });
            const lines = buffer.split('\n');
            buffer = lines.pop() ?? '';

            for (const line of lines) {
                if (!line.startsWith('data: ')) continue;
                try {
                    const parsed = JSON.parse(line.slice(6));
                    if (parsed.method === 'notifications/progress') {
                        opts.onProgress?.(parsed.params as ProgressParams);
                    } else {
                        finalResult = parsed;
                    }
                } catch {
                    // ignore malformed SSE lines
                }
            }
        }

        return { ...finalResult, sessionId: returnedSessionId };
    }

    const data = await res.json();
    return { ...data, sessionId: returnedSessionId };
}

function formatDuration(ms: number): string {
    if (ms < 1000) return `${Math.round(ms)}ms`;
    return `${(ms / 1000).toFixed(1)}s`;
}

// --- first-run setup --------------------------------------------------------

/**
 * Interactive first-run setup. For local mode, immediately starts the
 * container with admin credentials passed as `-e` env vars — the server's
 * onboarding flow consumes them once to create the admin user, then the
 * info lives in the container's database. Nothing about the admin user is
 * persisted on the host.
 */
async function setup(): Promise<void> {
    const modeInput = (
        await prompt('Run mode — [l]ocal docker or [r]emote server? [l]: ')
    ).toLowerCase();
    const mode = modeInput.startsWith('r') ? 'remote' : 'local';
    setEnvLocal('MCP_MODE', mode);
    process.env.MCP_MODE = mode;

    if (mode === 'remote') {
        const url = await prompt('AlertD server URL (e.g. https://mycompany.alertd.ai): ');
        if (url) {
            setEnvLocal('MCP_SERVER_URL', url);
            process.env.MCP_SERVER_URL = url;
        }
        console.log('Remote mode configured. Saved to .env.local.');
        return;
    }

    setEnvLocal('MCP_SERVER_URL', `http://localhost:${LOCAL_PORT}`);
    process.env.MCP_SERVER_URL = `http://localhost:${LOCAL_PORT}`;

    // Refuse to overwrite an existing container — the user must remove it first.
    checkDockerAvailable();
    const inspect = dockerRun(['inspect', '-f', '{{.State.Running}}', CONTAINER_NAME]);
    if (inspect.code === 0) {
        throw new Error(
            `Container ${CONTAINER_NAME} already exists. Remove it first: docker rm -f ${CONTAINER_NAME} && docker volume rm ${PGDATA_VOLUME}`,
        );
    }

    console.log('\nLocal mode — the alertd container needs an initial admin user.');
    const email = await prompt('Admin email: ');
    if (!email.includes('@')) throw new Error('Invalid email.');
    const name = await prompt(`Admin display name [${email.split('@')[0]}]: `);
    const password = await prompt('Admin password: ');
    if (!password) throw new Error('Password is required.');

    createContainer({ email, name: name || undefined, password });

    process.stderr.write(`Waiting for ${CONTAINER_NAME} on :${LOCAL_PORT}...\n`);
    await waitForPort(LOCAL_PORT);

    console.log(`\nLocal mode configured. Container ${CONTAINER_NAME} is running on :${LOCAL_PORT}.`);
    console.log(`Admin user ${email} will be created by the server's onboarding flow.`);
}

// --- main ------------------------------------------------------------------

async function main(): Promise<void> {
    loadLocalEnv();

    const args = process.argv.slice(2);

    // Simple arg parsing — no heavy yargs needed
    const flags: Record<string, string> = {};
    const positional: string[] = [];

    const booleanFlags = new Set(['help', 'h']);

    for (let i = 0; i < args.length; i++) {
        if (args[i].startsWith('--')) {
            const [key, ...rest] = args[i].slice(2).split('=');
            if (rest.length) {
                flags[key] = rest.join('=');
            } else if (booleanFlags.has(key) || args[i + 1]?.startsWith('--') || args[i + 1] === undefined) {
                flags[key] = 'true';
            } else {
                flags[key] = args[++i];
            }
        } else {
            positional.push(args[i]);
        }
    }

    const command = positional[0];
    let baseUrl = flags.url ?? process.env.MCP_SERVER_URL ?? undefined;

    if (command === 'setup') {
        await setup();
        return;
    }

    if (command === 'login') {
        await login(baseUrl);
        return;
    }

    if (command === 'logout') {
        removeEnvLocal('MCP_TOKEN');
        delete process.env.MCP_TOKEN;
        console.log('Logged out (MCP_TOKEN removed from .env.local).');
        return;
    }

    if (flags.help || flags.h || command === 'help') {
        // Name the binary as it was actually invoked. In a compiled bun binary
        // process.execPath is the real executable; under `bun run` it's the
        // runtime itself, so fall back to the canonical name.
        const exe = basename(process.execPath).replace(/\.exe$/, '');
        const prog = ['bun', 'node'].includes(exe) ? 'alertd-mcp' : exe;
        console.log(`Usage: ${prog} [options] "<query>"
       ${prog} setup
       ${prog} login

Commands:
  setup                  Interactive first-run setup (local docker vs remote, admin user)
  login                  Authenticate via browser and save token to .env.local
  logout                 Remove saved token from .env.local

Options:
  --url <url>            MCP server base URL
  --token <token>        Bearer token (overrides MCP_TOKEN env var)
  --tool <name>          Tool to call (default: aws_discovery)
  --help                 Show this help`);
        return;
    }

    // Auto-trigger first-run setup when nothing is configured yet.
    if (!process.env.MCP_MODE && !process.env.MCP_SERVER_URL) {
        console.log('No MCP configuration found — running first-time setup.\n');
        await setup();
        baseUrl = process.env.MCP_SERVER_URL;
    }

    const query = positional.join(' ') || undefined;
    const toolName = flags.tool ?? 'aws_discovery';
    let token: string | undefined = flags.token ?? process.env.MCP_TOKEN;

    // No token — run login flow now (which also prompts for server URL if needed)
    if (!token) {
        token = await login(baseUrl);
        // login() may have set MCP_SERVER_URL, re-read it
        baseUrl = process.env.MCP_SERVER_URL ?? 'http://localhost:1776';
    }

    baseUrl ??= 'http://localhost:1776';

    if (!query) {
        console.error('Error: no query provided');
        console.error('Usage: bun run mcp "what is in my aws"');
        process.exit(1);
    }

    // Local mode (MCP_MODE=local, or default when baseUrl points at localhost):
    // ensure the standalone container is running and fetch a fresh federation
    // token to forward on every request.
    const mode = process.env.MCP_MODE ?? (isLocalUrl(baseUrl) ? 'local' : 'remote');
    let federationToken: string | undefined;
    if (mode === 'local') {
        await ensureDockerContainer();
        process.stderr.write('Fetching AWS federation token...\n');
        federationToken = getFederationToken();
    }

    console.log(`\n--- AlertD MCP CLI ---`);
    console.log(`Server: ${baseUrl}`);
    console.log(`Mode:   ${mode}`);
    console.log(`Tool:   ${toolName}`);
    console.log(`Query:  "${query}"`);
    console.log();

    // Initialize session — if 401, token is stale: re-login once and retry
    process.stderr.write('Connecting...');
    let initResult: Awaited<ReturnType<typeof mcpRpc>>;
    try {
        initResult = await mcpRpc(baseUrl, token, 'initialize', {}, null, {
            stream: true,
            federationToken,
        });
    } catch (err: any) {
        if (err.status === 401) {
            process.stderr.write(' token expired, re-authenticating...\n');
            token = await login(baseUrl);
            process.stderr.write('Connecting...');
            initResult = await mcpRpc(baseUrl, token, 'initialize', {}, null, {
                stream: true,
                federationToken,
            });
        } else {
            throw err;
        }
    }

    if (initResult.error) {
        console.error(`\nInitialize error: ${JSON.stringify(initResult.error)}`);
        process.exit(1);
    }

    const sessionId = initResult.sessionId;
    if (!sessionId) {
        console.error('\nError: server did not return a session ID');
        process.exit(1);
    }
    process.stderr.write(` session ${sessionId.slice(0, 8)}...\n\n`);

    // Call the tool with streaming progress
    const callResult = await mcpRpc(
        baseUrl,
        token,
        'tools/call',
        { name: toolName, arguments: { query } },
        sessionId,
        {
            stream: true,
            federationToken,
            onProgress(params) {
                if (params.message) {
                    try {
                        const status = JSON.parse(params.message);
                        if (status.text) {
                            const timing =
                                status.durationMs !== undefined
                                    ? ` (${formatDuration(status.durationMs)})`
                                    : '';
                            if (status.type === 'analysis:chunk') {
                                process.stderr.write(status.text);
                            } else {
                                process.stderr.write(status.text + timing + '\n');
                            }
                        }
                    } catch {
                        process.stderr.write(String(params.message) + '\n');
                    }
                }
            },
        },
    );

    console.log();

    if (callResult.error) {
        console.error(`Error: ${JSON.stringify(callResult.error)}`);
        process.exit(1);
    }

    const content = callResult.result?.content;
    if (Array.isArray(content)) {
        for (const item of content) {
            if (item.type === 'text' && item.text) {
                try {
                    const parsed = JSON.parse(item.text);
                    if (parsed.data) {
                        console.log('--- Result ---');
                        console.log(parsed.data);
                    }
                    if (parsed.sessionUrl) {
                        console.log(`\nSession: ${parsed.sessionUrl}`);
                    }
                } catch {
                    console.log(item.text);
                }
            }
        }
    } else {
        console.log(JSON.stringify(callResult.result, null, 2));
    }
}

main().then(() => process.exit(0));
