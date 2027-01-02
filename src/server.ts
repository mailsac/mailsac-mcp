import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { readFile, stat } from 'node:fs/promises';
import { z } from 'zod';
import { extractCodes, extractLinks, pickActionLink } from './extract.js';
import { FullMessage, HtmlCheck, Mailsac, MailsacError, MessageSummary, PlacementTest, Preview, Source, uniqueAddress, VERSION } from './mailsac.js';

export type Options = {
    client: Mailsac;
    defaultDomain: string;
    now?: () => number;
    sleep?: (ms: number) => Promise<void>;
};

const MAX_TEXT = 12_000;
const MAX_HTML = 1024 * 1024;
const ASK_AGAIN_MS = 10_000;
const PUBLIC_DOMAIN = 'mailsac.com';

const text = (value: unknown) => ({
    content: [{ type: 'text' as const, text: typeof value === 'string' ? value : JSON.stringify(value, null, 2) }],
});
const failure = (err: unknown) => ({
    isError: true,
    content: [{ type: 'text' as const, text: err instanceof MailsacError ? err.message : `Error: ${(err as Error)?.message || err}` }],
});
const truncate = (value: string) =>
    value.length > MAX_TEXT ? `${value.slice(0, MAX_TEXT)}\n…[truncated ${value.length - MAX_TEXT} characters]` : value;

function summarize(message: MessageSummary) {
    return {
        messageId: message._id,
        subject: message.subject,
        from: message.from?.[0]?.address || null,
        received: message.received,
        attachments: message.attachments?.length || 0,
    };
}

function withContent(message: FullMessage) {
    const body = message.text || '';
    const links = extractLinks(body, message.links || []);
    return {
        ...summarize(message),
        address: message.inbox,
        actionLink: pickActionLink(links),
        codes: [...new Set([...(message.codes || []), ...extractCodes(body)])],
        links,
        text: truncate(body),
    };
}

/** What the tools that take an email accept: one that Mailsac received, or HTML. */
const EMAIL = {
    htmlFile: z.string().optional().describe('Path of an .html file on this computer with the whole email. Better than html for long emails.'),
    html: z.string().optional().describe('The HTML of the whole email'),
    subject: z.string().max(300).optional().describe('Subject, with html or htmlFile'),
    address: z.string().email().optional().describe('Instead of HTML: the address of an email that Mailsac received'),
    messageId: z.string().optional().describe('The email at that address, from wait_for_email or list_emails'),
};
type EmailInput = { htmlFile?: string; html?: string; subject?: string; address?: string; messageId?: string };

async function sourceOf({ htmlFile, html, subject, address, messageId }: EmailInput): Promise<Source> {
    if (address && messageId) return { address, messageId };
    if (htmlFile) {
        if (!/\.html?$/i.test(htmlFile)) throw new Error('htmlFile must be an .html file');
        if ((await stat(htmlFile)).size > MAX_HTML) throw new Error('The HTML can have 1 MB at most');
        return { subject, html: await readFile(htmlFile, 'utf8') };
    }
    if (html?.trim()) return { subject, html };
    throw new Error('Give htmlFile, html, or address and messageId');
}

/** The findings without the passed checks, and with a few places each. */
const shortCheck = ({ summary, findings }: HtmlCheck) => ({
    summary: summary.text,
    findings: findings.map((f) => ({ level: f.level, title: f.title, detail: f.detail, fix: f.fix, ...(f.apps.length ? { emailApps: f.apps } : {}), ...(f.where.length ? { where: f.where.slice(0, 5) } : {}) })),
});
const shortPreview = (p: Preview) => ({
    previewId: p._id,
    status: p.status,
    ready: `${p.ready} of ${p.total} pictures`,
    pictures: p.previews.map((x) => ({ device: x.device, app: `${x.name}${x.dark ? ', dark mode' : ''}`, status: x.status })),
    webPage: `https://mailsac.com/v2/email-previews/${p._id}`,
});
const shortPlacement = (t: PlacementTest) => {
    const providers = new Map<string, Record<string, number>>();
    for (const { provider, landed, folder } of t.results) {
        const places = providers.get(provider) || {};
        const place = landed === 'tab' ? `tab ${folder}` : landed;
        places[place] = (places[place] || 0) + 1;
        providers.set(provider, places);
    }
    return {
        testId: t._id,
        status: t.status,
        result: t.codeMissing ? 'The email arrived without the code. Add the code to the subject or the text and send it again.' : t.summary.text,
        ...(t.status === 'expired' ? { next: 'This test was not used up. Start another one for a new code.' } : {}),
        mailboxes: { reached: t.summary.reached, spam: t.summary.spam, missing: t.summary.missing, waiting: t.summary.waiting, total: t.summary.total },
        providers: Object.fromEntries(providers),
        toFix: t.checks.filter((c) => !c.ok).map(({ name, detail, fix }) => ({ name, detail, fix })),
        ...(t.content ? { email: shortCheck(t.content) } : {}),
        webPage: `https://mailsac.com/v2/inbox-placement/${t._id}`,
    };
};

export function createServer({ client, defaultDomain, now, sleep }: Options): McpServer {
    const clock = now || Date.now;
    const pause = sleep || ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
    /** Asks again every few seconds until it is done or the time is up. */
    const until = async <T>(ask: () => Promise<T>, done: (value: T) => boolean, seconds: number): Promise<T> => {
        const deadline = clock() + seconds * 1000;
        for (let value = await ask(); ; value = await ask()) {
            if (done(value) || clock() + ASK_AGAIN_MS > deadline) return value;
            await pause(ASK_AGAIN_MS);
        }
    };
    const server = new McpServer(
        { name: 'mailsac', version: VERSION },
        {
            instructions:
                'Mailsac test inboxes for checking the email an application sends. Typical flow: create_test_address, ' +
                'use the address in the app (sign up, reset a password, request a code), wait_for_email, then follow ' +
                'actionLink or enter one of codes, and delete_emails when done. Addresses on mailsac.com are public: ' +
                'anyone who guesses the address can read it, so only use made-up data there, or use a private domain ' +
                '(see list_domains). Every API call uses Mailsac operations. To check the email itself: check_html finds what ' +
                'breaks in email apps, check_spam scores a received email, preview_email takes pictures in real email apps ' +
                'and start_placement_test shows whether an email lands in the inbox or in spam.',
        },
    );

    server.registerTool(
        'create_test_address',
        {
            title: 'Create a test email address',
            description:
                'Return a new, unique address that can receive email immediately, with nothing to set up. ' +
                'Use one address per test so tests never read each other\'s mail. Makes no API call.',
            inputSchema: {
                prefix: z.string().max(30).optional().describe('Readable start of the address, e.g. "signup"'),
                domain: z
                    .string()
                    .optional()
                    .describe(`Domain to use. Defaults to ${defaultDomain}. Use a private domain for real or sensitive data.`),
            },
        },
        async ({ prefix, domain }) => {
            const chosen = (domain || defaultDomain).toLowerCase();
            const address = uniqueAddress(chosen, prefix);
            return text({
                address,
                public: chosen === PUBLIC_DOMAIN,
                ...(chosen === PUBLIC_DOMAIN
                    ? {
                          webInbox: `https://mailsac.com/inbox/${address}`,
                          note: 'Public inbox: anyone who knows the address can read it. Use made-up data only.',
                      }
                    : {}),
            });
        },
    );

    server.registerTool(
        'wait_for_email',
        {
            title: 'Wait for an email',
            description:
                'Wait until a matching email is at an address, then return its subject, sender, text, links, the most ' +
                'likely confirm/reset/login link (actionLink) and candidate one-time codes. An email that is already ' +
                'there is returned at once. An email that arrives uses 3 Mailsac operations; 50 seconds without one use 1.',
            inputSchema: {
                address: z.string().email().describe('Address to watch'),
                subjectContains: z.string().optional().describe('Only match emails whose subject contains this text'),
                fromContains: z.string().optional().describe('Only match emails whose sender contains this text'),
                receivedAfter: z
                    .string()
                    .optional()
                    .describe('ISO timestamp; ignore emails received before it (useful when an address is reused)'),
                timeoutSeconds: z.number().int().min(1).max(300).default(60).describe('Give up after this long'),
            },
        },
        async ({ address, subjectContains, fromContains, receivedAfter, timeoutSeconds }) => {
            try {
                const since = receivedAfter ? new Date(receivedAfter) : undefined;
                if (since && Number.isNaN(since.getTime())) throw new Error('receivedAfter must be an ISO date-time');
                const deadline = clock() + timeoutSeconds * 1000;
                for (let left = timeoutSeconds; left >= 1; left = Math.floor((deadline - clock()) / 1000)) {
                    const found = await client.waitForMessage(address, {
                        timeout: Math.min(left, 50),
                        subject: subjectContains || undefined,
                        from: fromContains || undefined,
                        since: since?.toISOString(),
                    });
                    if (found) return text(withContent(found));
                }
                return {
                    isError: true,
                    content: [
                        {
                            type: 'text' as const,
                            text:
                                `No matching email reached ${address} within ${timeoutSeconds} seconds. ` +
                                'Check that the app sent to exactly this address, that its mail provider is configured, ' +
                                'and try a longer timeout for real delivery.',
                        },
                    ],
                };
            } catch (err) {
                return failure(err);
            }
        },
    );

    server.registerTool(
        'list_emails',
        {
            title: 'List emails at an address',
            description: 'List the emails currently stored for an address, newest first (no bodies). One operation.',
            inputSchema: { address: z.string().email() },
        },
        async ({ address }) => {
            try {
                const messages = await client.listMessages(address);
                return text(
                    messages
                        .sort((a, b) => Date.parse(b.received) - Date.parse(a.received))
                        .map(summarize),
                );
            } catch (err) {
                return failure(err);
            }
        },
    );

    server.registerTool(
        'read_email',
        {
            title: 'Read an email',
            description:
                'Read one email. format "text" (default) also returns links, actionLink and codes; "html" returns the ' +
                'HTML body; "raw" the full MIME source; "headers" the parsed headers.',
            inputSchema: {
                address: z.string().email(),
                messageId: z.string().min(1),
                format: z.enum(['text', 'html', 'raw', 'headers']).default('text'),
            },
        },
        async ({ address, messageId, format }) => {
            try {
                if (format === 'headers') return text(await client.readHeaders(address, messageId));
                const body = await client.readText(address, messageId, format);
                if (format !== 'text') return text(truncate(body));
                const links = extractLinks(body);
                return text({ messageId, actionLink: pickActionLink(links), codes: extractCodes(body), links, text: truncate(body) });
            } catch (err) {
                return failure(err);
            }
        },
    );

    server.registerTool(
        'delete_emails',
        {
            title: 'Delete emails',
            description: 'Delete one email (messageId) or every email at an address (omit messageId). Clean up after a test.',
            inputSchema: { address: z.string().email(), messageId: z.string().optional() },
            annotations: { destructiveHint: true },
        },
        async ({ address, messageId }) => {
            try {
                if (messageId) {
                    await client.deleteMessage(address, messageId);
                    return text({ deleted: 1, address });
                }
                try {
                    await client.deleteAllMessages(address);
                    return text({ deleted: 'all', address });
                } catch (err) {
                    // Deleting a whole inbox needs ownership (e.g. a public address); delete message by message instead.
                    if (!(err instanceof MailsacError) || (err.status !== 401 && err.status !== 403)) throw err;
                    const messages = await client.listMessages(address);
                    for (const message of messages) await client.deleteMessage(address, message._id);
                    return text({ deleted: messages.length, address });
                }
            } catch (err) {
                return failure(err);
            }
        },
    );

    server.registerTool(
        'check_html',
        {
            title: 'Check the HTML of an email',
            description:
                'Find what breaks in Gmail, Outlook, Apple Mail and other email apps, broken links and images, unfilled ' +
                'template fields and accessibility problems, each with how to fix it. Takes HTML, or an email that Mailsac ' +
                'received. A few seconds, one operation.',
            inputSchema: { ...EMAIL, template: z.boolean().optional().describe('true when the HTML still has template fields such as {{first_name}}') },
            annotations: { readOnlyHint: true },
        },
        async ({ template, ...email }) => {
            try {
                const source = await sourceOf(email);
                return text(shortCheck(await client.checkHtml('html' in source && template ? { ...source, template } : source)));
            } catch (err) {
                return failure(err);
            }
        },
    );

    server.registerTool(
        'check_spam',
        {
            title: 'Check an email for spam',
            description:
                'Score an email that Mailsac received from 0 to 10 (10 is best): SpamAssassin, SPF, DKIM, DMARC, server name, ' +
                'blocklists and content, and what to fix. Send the email to a Mailsac address first and get its messageId ' +
                'from wait_for_email. One operation.',
            inputSchema: { address: z.string().email(), messageId: z.string().min(1) },
            annotations: { readOnlyHint: true },
        },
        async ({ address, messageId }) => {
            try {
                const { score, text: verdict, limited, lost, sender, content } = await client.checkSpam(address, messageId);
                return text({
                    score,
                    outOf: 10,
                    verdict,
                    ...(limited ? { limited } : {}),
                    lostPoints: lost,
                    sender: sender.map(({ name, ok, detail, fix }) => ({ name, ok, detail, ...(fix ? { fix } : {}) })),
                    ...(content ? { email: shortCheck(content) } : {}),
                });
            } catch (err) {
                return failure(err);
            }
        },
    );

    server.registerTool(
        'preview_email',
        {
            title: 'Preview an email in real email apps',
            description:
                'Open an email in Gmail, Outlook, Yahoo and Apple Mail on computers and phones, some in dark mode, and take ' +
                '13 pictures. Takes HTML (at least 1,000 characters), or an email that Mailsac received. Look at the pictures ' +
                'with view_preview. It takes about a minute and uses one of the account\'s previews (every plan has some each month).',
            inputSchema: { ...EMAIL, waitSeconds: z.number().int().min(0).max(240).default(90).describe('How long to wait for the pictures') },
        },
        async ({ waitSeconds, ...email }) => {
            try {
                const { _id } = await client.startPreview(await sourceOf(email));
                return text(shortPreview(await until(() => client.getPreview(_id), (p) => p.status === 'done', waitSeconds)));
            } catch (err) {
                return failure(err);
            }
        },
    );

    server.registerTool(
        'view_preview',
        {
            title: 'Look at pictures of a preview',
            description:
                'Return pictures of a preview, to see how the email looks. Without devices it only says which pictures are ready.',
            inputSchema: {
                previewId: z.string().min(1),
                devices: z.array(z.string()).max(4).optional().describe('Up to 4, e.g. ["gmail_web", "iphone_mail_dm", "outlook_win"]'),
            },
            annotations: { readOnlyHint: true },
        },
        async ({ previewId, devices }) => {
            try {
                if (!devices?.length) return text(shortPreview(await client.getPreview(previewId)));
                const pictures = await Promise.all(devices.map((device) => client.getPicture(previewId, device)));
                return {
                    content: pictures.flatMap((picture, i) => [
                        { type: 'text' as const, text: devices[i] },
                        { type: 'image' as const, ...picture },
                    ]),
                };
            } catch (err) {
                return failure(err);
            }
        },
    );

    server.registerTool(
        'start_placement_test',
        {
            title: 'Start an inbox placement test',
            description:
                'Get the addresses of 22 real mailboxes at Gmail, Outlook, Yahoo, iCloud and others, and a code. Send one email ' +
                'to each of them the way the app sends its emails, with the code in the subject or the text. The code works for 15 ' +
                'minutes, so have the email ready before you call this. Then ask ' +
                'get_placement_test where it landed. Uses one of the account\'s tests once the email arrives (every plan has some each month).',
            inputSchema: {},
        },
        async () => {
            try {
                const { _id, code, addresses, expires } = await client.startPlacementTest();
                return text({ testId: _id, code, ...(expires ? { sendBefore: expires } : {}), addresses });
            } catch (err) {
                return failure(err);
            }
        },
    );

    server.registerTool(
        'get_placement_test',
        {
            title: 'See where the email landed',
            description:
                'The result of an inbox placement test: inbox, tab, spam or missing for each provider, the sender\'s setup and ' +
                'what to fix. Most mailboxes answer within a minute.',
            inputSchema: { testId: z.string().min(1), waitSeconds: z.number().int().min(0).max(240).default(90).describe('How long to wait for the mailboxes') },
            annotations: { readOnlyHint: true },
        },
        async ({ testId, waitSeconds }) => {
            try {
                return text(shortPlacement(await until(() => client.getPlacementTest(testId), (t) => t.status === 'done' || t.status === 'expired', waitSeconds)));
            } catch (err) {
                return failure(err);
            }
        },
    );

    server.registerTool(
        'list_domains',
        {
            title: 'List private domains',
            description:
                'List the private domains on this Mailsac account. Mail to a private domain is visible only to the ' +
                'account; pass one as `domain` to create_test_address.',
            inputSchema: {},
        },
        async () => {
            try {
                const domains = await client.listDomains();
                return text({
                    defaultDomain,
                    privateDomains: domains.map((d) => d._id || d.domain),
                    ...(domains.length
                        ? {}
                        : { note: 'No private domains. Add one, or a free yourteam.msdc.co subdomain, at https://mailsac.com/domains' }),
                });
            } catch (err) {
                return failure(err);
            }
        },
    );

    return server;
}
