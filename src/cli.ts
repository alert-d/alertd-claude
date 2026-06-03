/**
 * AlertD CLI — run a react-loop query against the AlertD server from the
 * command line. Streams the loop's progress and analysis over SSE.
 *
 * Usage:
 *   alertd setup                             # configure your AlertD domain
 *   alertd login                             # authenticate and save token
 *   alertd "what is in my aws"
 *   alertd --url https://mycompany.alertd.ai "list my EC2 instances"
 */
import { createServer } from 'http';
import { readFileSync, writeFileSync, existsSync, mkdirSync, createReadStream, createWriteStream, openSync } from 'fs';
import { resolve, basename, dirname } from 'path';
import { homedir } from 'os';
import { createHash, randomBytes } from 'crypto';
import { exec } from 'child_process';
import { createInterface } from 'readline';

const ROOT = process.cwd();

/**
 * Global config file shared by the CLI across every working directory:
 *   $ALERTD_CONFIG_DIR/config.env   (explicit override), else
 *   $XDG_CONFIG_HOME/alertd/config.env, else
 *   ~/.config/alertd/config.env
 * Holds MCP_SERVER_URL, MCP_TOKEN, ALERTD_SESSION_ID. The CLI used to keep
 * these in a per-directory .env.local; a project .env/.env.local still
 * overrides the global config so local dev setups keep working.
 */
const CONFIG_DIR =
    process.env.ALERTD_CONFIG_DIR ??
    resolve(process.env.XDG_CONFIG_HOME ?? resolve(homedir(), '.config'), 'alertd');
const CONFIG_FILE = resolve(CONFIG_DIR, 'config.env');
const LOCAL_CONFIG_FILE = resolve(ROOT, '.env.local');

/**
 * Where setEnvLocal/removeEnvLocal write. Defaults to the global config file;
 * the --local flag (see main) points it at the project ./.env.local instead.
 */
let configWriteFile = CONFIG_FILE;

// --- env helpers -----------------------------------------------------------

/** Parse a key=value env file into process.env without clobbering set keys. */
function loadEnvFile(path: string): void {
    let content: string;
    try {
        content = readFileSync(path, 'utf-8');
    } catch {
        return; // file not found — ok
    }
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
}

/**
 * Load config with precedence (first writer of a key sticks; real shell env
 * vars are already in process.env so they always win):
 *   shell env  >  ./.env.local  >  ./.env  >  global config
 * i.e. a project .env/.env.local overrides the global config for local dev.
 */
function loadLocalEnv(): void {
    loadEnvFile(resolve(ROOT, '.env.local'));
    loadEnvFile(resolve(ROOT, '.env'));
    loadEnvFile(CONFIG_FILE);
}

/** Remove a key from the active config file. No-op if not present. */
function removeEnvLocal(key: string): void {
    if (!existsSync(configWriteFile)) return;
    const lines = readFileSync(configWriteFile, 'utf-8').split('\n');
    const filtered = lines.filter((l) => !l.trimStart().startsWith(`${key}=`));
    writeFileSync(configWriteFile, filtered.join('\n'));
}

/**
 * Set or update a key in the active config file (global by default, or
 * ./.env.local with --local), creating the directory and file if needed and
 * updating the line in place when the key already exists.
 */
function setEnvLocal(key: string, value: string): void {
    let content = '';
    if (existsSync(configWriteFile)) {
        content = readFileSync(configWriteFile, 'utf-8');
    } else {
        mkdirSync(dirname(configWriteFile), { recursive: true });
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

    writeFileSync(configWriteFile, lines.join('\n'));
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
    // When stdin isn't a TTY (e.g. the binary was spawned from `curl ... | sh`,
    // where stdin is the piped script) read straight from the controlling
    // terminal so interactive prompts still work. Falls back to stdin/stdout.
    let input: NodeJS.ReadableStream = process.stdin;
    let output: NodeJS.WritableStream = process.stdout;
    let closeTty: (() => void) | undefined;
    if (!process.stdin.isTTY && process.platform !== 'win32') {
        try {
            // openSync throws synchronously (ENXIO) when there's no controlling
            // terminal — unlike createReadStream, which fails via an async error
            // event we couldn't catch. Probe with it, then wrap the fds.
            const rfd = openSync('/dev/tty', 'r');
            const wfd = openSync('/dev/tty', 'w');
            const ttyIn = createReadStream('', { fd: rfd });
            const ttyOut = createWriteStream('', { fd: wfd });
            input = ttyIn;
            output = ttyOut;
            closeTty = () => {
                ttyIn.destroy();
                ttyOut.destroy();
            };
        } catch {
            // No controlling terminal — stick with stdin/stdout.
        }
    }
    const rl = createInterface({ input, output });
    return new Promise((resolve) => {
        rl.question(question, (answer) => {
            rl.close();
            closeTty?.();
            resolve(answer.trim());
        });
    });
}

// --- OAuth login flow -------------------------------------------------------

/**
 * Run the OAuth PKCE login flow.
 * If serverUrl is not provided, prompts for the domain and saves it to config.
 * Always fetches a fresh token (clears any existing MCP_TOKEN first).
 */
async function login(serverUrl: string | undefined): Promise<string> {
    if (!serverUrl) {
        const saved = process.env.MCP_SERVER_URL;
        const input = await prompt(
            `AlertD domain${saved ? ` [${saved}]` : ' (e.g. mycompany.alertd.ai)'}: `,
        );
        serverUrl = input ? normalizeServerUrl(input) : saved;
        if (!serverUrl) throw new Error('A domain is required.');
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
    opts: { chatId?: string } & RunCallbacks = {},
): Promise<RunResult> {
    const headers: Record<string, string> = {
        'Content-Type': 'application/json',
        Accept: 'text/event-stream',
        Cookie: `token=${token}`,
    };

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
 * Normalize a user-entered domain or URL into a base URL. Adds https:// when
 * no scheme is given and strips any trailing slash.
 */
function normalizeServerUrl(input: string): string {
    const trimmed = input.trim().replace(/\/+$/, '');
    return /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
}

/**
 * Interactive setup. Asks for the AlertD domain and saves it to the global
 * config as MCP_SERVER_URL. Returns the resolved base URL.
 */
async function setup(): Promise<string> {
    console.log('Configure your AlertD server.\n');
    const saved = process.env.MCP_SERVER_URL;
    const input = await prompt(
        `AlertD domain${saved ? ` [${saved}]` : ' (e.g. mycompany.alertd.ai)'}: `,
    );
    const url = input ? normalizeServerUrl(input) : saved;
    if (!url) throw new Error('A domain is required.');

    setEnvLocal('MCP_SERVER_URL', url);
    process.env.MCP_SERVER_URL = url;
    console.log(`\nSaved ${url} to ${configWriteFile}`);
    return url;
}

// --- main ------------------------------------------------------------------

async function main(): Promise<void> {
    loadLocalEnv();

    const args = process.argv.slice(2);

    // Simple arg parsing — no heavy yargs needed
    const flags: Record<string, string> = {};
    const positional: string[] = [];

    const booleanFlags = new Set(['help', 'h', 'new', 'clear', 'analysis-only', 'a', 'local']);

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

    // --local writes config to ./.env.local instead of the global file.
    if (flags.local) configWriteFile = LOCAL_CONFIG_FILE;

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
        console.log('Logged out (MCP_TOKEN removed from config).');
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
  setup                  Configure your AlertD domain (saved to global config)
  login                  Authenticate via browser and save the token
  logout                 Remove the saved token

Options:
  --url <url>            AlertD server base URL (overrides saved config)
  --token <token>        Auth token (overrides MCP_TOKEN env var)
  --new, --clear         Start a fresh session instead of continuing the last one
  --analysis-only, -a    Print only the analysis (suppress progress/banner)
  --local                Write config to ./.env.local instead of the global file
  --help                 Show this help

Config is stored globally at ${CONFIG_FILE}
(a project .env/.env.local overrides it; --local writes there instead).
Queries continue the previous session by default; pass --new (or --clear)
to start a fresh conversation.`);
        return;
    }

    // Auto-run setup when there's no server configured yet.
    if (!baseUrl) {
        console.log('No AlertD configuration found — running setup.\n');
        baseUrl = await setup();
    }

    const query = positional.join(' ') || undefined;
    let token: string | undefined = flags.token ?? process.env.MCP_TOKEN;

    // No token — run the login flow now.
    if (!token) {
        token = await login(baseUrl);
        // login() may have updated MCP_SERVER_URL — re-read it.
        baseUrl = process.env.MCP_SERVER_URL ?? baseUrl;
    }

    if (!query) {
        console.error('Error: no query provided');
        console.error('Usage: alertd "what is in my aws"');
        process.exit(1);
    }

    // --analysis-only (alias -a): emit just the streamed analysis on stdout,
    // suppressing the banner, progress, session info, and replay footer. Makes
    // the output clean to pipe or capture.
    const analysisOnly = !!(flags['analysis-only'] || flags.a);

    if (!analysisOnly) {
        const banner =
            `\n--- AlertD CLI ---\n` +
            `Server: ${baseUrl}\n` +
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
