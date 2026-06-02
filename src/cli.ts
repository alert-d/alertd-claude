/**
 * AlertD CLI — run a react-loop query against the AlertD server from the
 * command line. Streams the loop's progress and analysis over SSE.
 *
 * Usage:
 *   bun run mcp login                        # authenticate and save token
 *   bun run mcp "what is in my aws"
 *   bun run mcp --url http://localhost:1776 "list my EC2 instances"
 */
import { createServer } from 'http';
import { readFileSync, writeFileSync, existsSync } from 'fs';
import { resolve, basename } from 'path';
import { createHash, randomBytes } from 'crypto';
import { exec, spawnSync } from 'child_process';
import { createInterface } from 'readline';
import { connect } from 'net';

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

// --- react-loop run --------------------------------------------------------

interface RunCallbacks {
    /** Generic status entries (anything that isn't an analysis chunk). */
    onStatus?: (status: Record<string, any>) => void;
    /** Streamed analysis text — emitted token-by-token as the loop reasons. */
    onAnalysisChunk?: (text: string) => void;
    /** Fired once when the server creates the session for this run. */
    onSessionStarted?: (data: Record<string, any>) => void;
}

interface RunResult {
    /** Payload of the terminal `done` event, if the run completed. */
    done?: Record<string, any>;
    /** Set when the server emitted an `error` event mid-stream. */
    errorMessage?: string;
}

/**
 * Create a new chat session and return its server-minted id.
 *
 * The react-loop `/run` endpoint threads a conversation by `chatId`, but it
 * only accepts a chatId that already exists and is owned by the caller's org
 * — it does NOT create one, and a client-invented UUID is rejected with 403.
 * So we mint a real chat here (same as the browser's chat flow) and reuse its
 * id across runs for conversation continuity. Auth is the `token` cookie.
 */
async function createChatSession(baseUrl: string, token: string): Promise<string> {
    const res = await fetch(`${baseUrl}/api/chat/sessions`, {
        method: 'POST',
        headers: {
            'Content-Type': 'application/json',
            Cookie: `token=${token}`,
        },
        // source_type is constrained to ('system','human'); omit it so the
        // server defaults to 'human' (a user-initiated chat).
        body: JSON.stringify({ name: 'AlertD CLI' }),
    });

    if (!res.ok) {
        const text = await res.text().catch(() => `HTTP ${res.status}`);
        const err = new Error(
            `Failed to create chat session (${res.status}): ${text}`,
        ) as Error & { status: number };
        err.status = res.status;
        throw err;
    }

    const row = (await res.json()) as { id?: string };
    if (!row.id) throw new Error('Chat session response had no id');
    return row.id;
}

/**
 * POST a query to /api/react-loop/run and consume the SSE response.
 *
 * The stream uses named SSE events (`event: <name>` / `data: <json>`):
 *   - status      incremental progress; `analysis:chunk` carries answer text
 *   - session:started (a status sub-type)  session/replay identifiers
 *   - done        terminal success — payload has expression / rowCount / replayPath
 *   - error       terminal failure — payload has `.message`
 *
 * Auth is a cookie (`token=<MCP_TOKEN>`). In local mode an AWS federation
 * token is forwarded so the server can reach the user's account.
 *
 * `chatId` threads the query into a conversation so prior turns stay in
 * context. The same id is reused across runs (persisted in .env.local) until
 * the user starts a fresh session.
 */
async function runReactLoop(
    baseUrl: string,
    token: string,
    query: string,
    opts: { federationToken?: string; chatId?: string } & RunCallbacks = {},
): Promise<RunResult> {
    const headers: Record<string, string> = {
        'Content-Type': 'application/json',
        Accept: 'text/event-stream',
        Cookie: `token=${token}`,
    };
    if (opts.federationToken) headers['X-AlertD-Federation-Token'] = opts.federationToken;

    const body: Record<string, unknown> = { query };
    if (opts.chatId) body.chatId = opts.chatId;

    const res = await fetch(`${baseUrl}/api/react-loop/run`, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
    });

    if (!res.ok) {
        const text = await res.text().catch(() => `HTTP ${res.status}`);
        const err = new Error(
            `react-loop request failed (${res.status}): ${text}`,
        ) as Error & { status: number };
        err.status = res.status;
        throw err;
    }

    const reader = res.body!.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    let eventType = '';
    const result: RunResult = {};

    while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split('\n');
        buffer = lines.pop() ?? '';

        for (const line of lines) {
            if (line.startsWith('event: ')) {
                eventType = line.slice(7).trim();
                continue;
            }
            if (!line.startsWith('data: ')) continue;

            let data: any;
            try {
                data = JSON.parse(line.slice(6));
            } catch {
                eventType = '';
                continue;
            }

            if (eventType === 'status') {
                if (data.type === 'analysis:chunk') {
                    opts.onAnalysisChunk?.(data.text ?? '');
                } else if (data.type === 'session:started') {
                    opts.onSessionStarted?.(data);
                } else {
                    opts.onStatus?.(data);
                }
            } else if (eventType === 'done') {
                result.done = data;
            } else if (eventType === 'error') {
                result.errorMessage = data?.message ?? 'Unknown error';
            }
            // 'incomplete' only occurs on replay streams — ignore for run.
            eventType = '';
        }
    }

    return result;
}

function formatDuration(ms: number): string {
    if (ms < 1000) return `${Math.round(ms)}ms`;
    return `${(ms / 1000).toFixed(1)}s`;
}

/**
 * Wrap text in the ANSI "faint" attribute so progress/chatter renders a shade
 * darker than the final analysis. Only colourises when the stream is a TTY —
 * piped or redirected output stays free of escape codes.
 */
function dim(text: string, isTty: boolean | undefined): string {
    return isTty ? `\x1b[2m${text}\x1b[0m` : text;
}

/** Write dimmed progress to stderr (no-op styling when not a TTY). */
function progress(text: string): void {
    process.stderr.write(dim(text, process.stderr.isTTY));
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

    const booleanFlags = new Set(['help', 'h', 'new', 'clear', 'analysis-only', 'a']);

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
        } else if (/^-[a-z]+$/i.test(args[i])) {
            // Short boolean flags, e.g. -a or bundled -ah. Long-form options
            // that take a value (--url, --token) have no short aliases.
            for (const ch of args[i].slice(1)) flags[ch] = 'true';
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
  --url <url>            AlertD server base URL
  --token <token>        Auth token (overrides MCP_TOKEN env var)
  --new, --clear         Start a fresh session instead of continuing the last one
  --analysis-only, -a    Print only the analysis (suppress progress/banner)
  --help                 Show this help

Queries continue the previous session by default (the session id is saved
in .env.local). Pass --new (or --clear) to start a fresh conversation.`);
        return;
    }

    // Auto-trigger first-run setup when nothing is configured yet.
    if (!process.env.MCP_MODE && !process.env.MCP_SERVER_URL) {
        console.log('No MCP configuration found — running first-time setup.\n');
        await setup();
        baseUrl = process.env.MCP_SERVER_URL;
    }

    const query = positional.join(' ') || undefined;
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
    // token to forward so the server can reach the user's AWS account.
    const mode = process.env.MCP_MODE ?? (isLocalUrl(baseUrl) ? 'local' : 'remote');
    let federationToken: string | undefined;
    if (mode === 'local') {
        await ensureDockerContainer();
        progress('Fetching AWS federation token...\n');
        federationToken = getFederationToken();
    }

    // --analysis-only (alias -a): emit just the streamed analysis on stdout,
    // suppressing the banner, progress, session info, and replay footer. Makes
    // the output clean to pipe or capture.
    const analysisOnly = !!(flags['analysis-only'] || flags.a);

    if (!analysisOnly) {
        const banner =
            `\n--- AlertD CLI ---\n` +
            `Server: ${baseUrl}\n` +
            `Mode:   ${mode}\n` +
            `Query:  "${query}"\n`;
        console.log(dim(banner, process.stdout.isTTY));
    }

    // Stream the react-loop. analysis:chunk text is the answer → stdout at
    // normal brightness; everything else (progress, session info) → stderr,
    // dimmed so the final analysis stands out. In --analysis-only mode the
    // stderr channel stays silent.
    let analysisStarted = false;
    // The server echoes { chatId, atomId, slug, sessionDir } here; chatId +
    // atomId are what the web UI links to (/chat/<chatId>#<atomId>).
    let sessionStarted: Record<string, any> | undefined;
    const callbacks: RunCallbacks = {
        onSessionStarted(data) {
            sessionStarted = data;
        },
        onStatus(status) {
            if (analysisOnly || !status.text) return;
            const timing =
                status.durationMs !== undefined
                    ? ` (${formatDuration(status.durationMs)})`
                    : '';
            progress(status.text + timing + '\n');
        },
        onAnalysisChunk(text) {
            if (!analysisStarted) {
                analysisStarted = true;
                if (!analysisOnly) progress('\n--- Analysis ---\n');
            }
            process.stdout.write(text);
        },
    };

    // Resolve the session this query threads into. The chat id is persisted in
    // .env.local so consecutive runs continue the same conversation; --new
    // (or --clear) forces a fresh chat. A reused id with no saved value mints a
    // real server chat (createChatSession) — a made-up id is rejected (403).
    let forceNew = !!(flags.new || flags.clear);

    async function resolveSession(reuse: boolean): Promise<{ id: string; created: boolean }> {
        if (reuse && process.env.ALERTD_SESSION_ID) {
            return { id: process.env.ALERTD_SESSION_ID, created: false };
        }
        const id = await createChatSession(baseUrl, token);
        setEnvLocal('ALERTD_SESSION_ID', id);
        process.env.ALERTD_SESSION_ID = id;
        return { id, created: true };
    }

    // Connect + run. Recover from two failures:
    //   401 → token is stale: re-login once and retry (keeps the session).
    //   403 → the saved chat is gone / not ours: drop it, mint a fresh chat,
    //         and retry once.
    let result: RunResult | undefined;
    for (let attempt = 0; attempt < 3 && result === undefined; attempt++) {
        try {
            const { id: chatId, created } = await resolveSession(!forceNew);
            forceNew = false; // a re-auth retry should reuse the id we settled on
            if (!analysisOnly) {
                progress(
                    `${created ? 'Started' : 'Continuing'} session ${chatId}\nConnecting...\n`,
                );
            }
            result = await runReactLoop(baseUrl, token, query, {
                federationToken,
                chatId,
                ...callbacks,
            });
        } catch (err: any) {
            if (err.status === 401) {
                if (!analysisOnly) progress('token expired, re-authenticating...\n');
                token = await login(baseUrl);
                continue;
            }
            if (err.status === 403) {
                if (!analysisOnly) progress('Saved session unavailable — starting a fresh one.\n');
                removeEnvLocal('ALERTD_SESSION_ID');
                delete process.env.ALERTD_SESSION_ID;
                forceNew = true;
                continue;
            }
            throw err;
        }
    }

    if (result === undefined) {
        console.error('\nError: could not complete the request.');
        process.exit(1);
    }

    if (analysisStarted) process.stdout.write('\n');

    if (result.errorMessage) {
        console.error(`\nError: ${result.errorMessage}`);
        process.exit(1);
    }

    // Link to the conversation in the web UI: /chat/<chatId>#<atomId>. Fall
    // back to the server's replay path only if the session info is missing.
    if (!analysisOnly) {
        const linkChatId = sessionStarted?.chatId ?? process.env.ALERTD_SESSION_ID;
        const atomId = sessionStarted?.atomId;
        if (linkChatId) {
            progress(
                `\nView in AlertD: ${baseUrl}/chat/${linkChatId}${atomId ? `#${atomId}` : ''}\n`,
            );
        } else if (result.done?.replayPath) {
            progress(`\nReplay: ${baseUrl}${result.done.replayPath}\n`);
        }
    }
}

main().then(() => process.exit(0));
