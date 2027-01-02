// A small Mailsac REST client. Every request identifies itself as the official MCP server
// (Mailsac-Client: mcp), which Mailsac counts in aggregate, never alongside message content.
import { randomBytes } from 'node:crypto';

export const VERSION = '0.3.1';

export type MessageSummary = {
    _id: string;
    inbox: string;
    subject: string | null;
    from: Array<{ address: string; name?: string }>;
    received: string;
    links?: string[] | null;
    attachments?: string[] | null;
    size?: number;
};

export type FullMessage = MessageSummary & { text: string; codes: string[] };

export type Domain = { _id: string; domain?: string };

export type Finding = { level: 'fix' | 'note'; title: string; detail: string; fix: string; apps: string[]; where: Array<{ line: number; code: string }> };
export type HtmlCheck = { summary: { fix: number; notes: number; text: string }; findings: Finding[] };
export type SpamCheck = {
    score: number | null;
    text: string;
    limited: string | null;
    lost: Array<{ for: string; points: number }>;
    sender: Array<{ name: string; ok: boolean; detail: string; fix?: string }>;
    content: HtmlCheck | null;
};
export type Preview = {
    _id: string;
    status: 'running' | 'done';
    subject: string;
    ready: number;
    total: number;
    previews: Array<{ device: string; name: string; dark: boolean; status: string }>;
};
export type PlacementTest = {
    _id: string;
    code: string;
    status: 'waiting' | 'running' | 'done' | 'expired';
    /** While it is waiting: when the code stops working. */
    expires?: string | null;
    /** The email came to the last address, without the code. */
    codeMissing?: boolean;
    addresses: string[];
    subject: string | null;
    from: string | null;
    summary: { text: string; reached: number; spam: number; missing: number; waiting: number; total: number };
    results: Array<{ provider: string; landed: string; folder: string }>;
    checks: Array<{ name: string; ok: boolean; detail: string; fix?: string }>;
    content: HtmlCheck | null;
};
/** An email that Mailsac received, or HTML. */
export type Source = { address: string; messageId: string } | { subject?: string; html: string; template?: boolean };

export class MailsacError extends Error {
    constructor(message: string, readonly status: number) {
        super(message);
    }
}

export class Mailsac {
    readonly baseUrl: string;
    constructor(
        private readonly apiKey: string,
        baseUrl = 'https://mailsac.com/api',
        private readonly fetchImpl: typeof fetch = fetch,
    ) {
        this.baseUrl = baseUrl.replace(/\/+$/, '');
    }

    private async request(path: string, init: RequestInit = {}): Promise<Response> {
        const res = await this.fetchImpl(`${this.baseUrl}${path}`, {
            ...init,
            headers: {
                'Mailsac-Key': this.apiKey,
                'Mailsac-Client': 'mcp',
                'User-Agent': `mailsac-mcp/${VERSION} (+https://github.com/mailsac/mailsac-mcp)`,
                Accept: 'application/json',
                ...(init.headers || {}),
            },
        });
        if (!res.ok) {
            let detail = '';
            try {
                const body = await res.json();
                detail = body?.message || '';
            } catch {
                /* not JSON */
            }
            throw new MailsacError(explain(res.status, detail), res.status);
        }
        return res;
    }

    async listMessages(address: string): Promise<MessageSummary[]> {
        const res = await this.request(`/addresses/${encodeURIComponent(address)}/messages`);
        return (await res.json()) as MessageSummary[];
    }

    /** The newest message that fits, as soon as there is one. Null when none came in time (50 seconds at most). */
    async waitForMessage(
        address: string,
        filter: { timeout: number; subject?: string; from?: string; since?: string },
    ): Promise<FullMessage | null> {
        const query = new URLSearchParams();
        for (const [name, value] of Object.entries(filter)) if (value !== undefined) query.set(name, String(value));
        try {
            const res = await this.request(`/addresses/${encodeURIComponent(address)}/messages/wait?${query}`);
            return (await res.json()) as FullMessage;
        } catch (err) {
            if (err instanceof MailsacError && err.status === 404) return null;
            throw err;
        }
    }

    async readText(address: string, messageId: string, format: 'text' | 'html' | 'raw' = 'text'): Promise<string> {
        const route = { text: 'text', html: 'body', raw: 'raw' }[format];
        const res = await this.request(`/${route}/${encodeURIComponent(address)}/${encodeURIComponent(messageId)}`, {
            headers: { Accept: 'text/plain, text/html, */*' },
        });
        return res.text();
    }

    async readHeaders(address: string, messageId: string): Promise<unknown> {
        const res = await this.request(
            `/addresses/${encodeURIComponent(address)}/messages/${encodeURIComponent(messageId)}/headers`,
        );
        return res.json();
    }

    async deleteMessage(address: string, messageId: string): Promise<void> {
        await this.request(`/addresses/${encodeURIComponent(address)}/messages/${encodeURIComponent(messageId)}`, {
            method: 'DELETE',
        });
    }

    async deleteAllMessages(address: string): Promise<void> {
        await this.request(`/addresses/${encodeURIComponent(address)}/messages`, { method: 'DELETE' });
    }

    private async post<T>(path: string, body: unknown): Promise<T> {
        const res = await this.request(path, { method: 'POST', body: JSON.stringify(body), headers: { 'Content-Type': 'application/json' } });
        return (await res.json()) as T;
    }

    private onMessage(address: string, messageId: string, what: string): string {
        return `/addresses/${encodeURIComponent(address)}/messages/${encodeURIComponent(messageId)}/${what}`;
    }

    async checkHtml(source: Source): Promise<HtmlCheck> {
        return 'html' in source ? this.post('/email-checks', source) : this.post(this.onMessage(source.address, source.messageId, 'checks'), {});
    }

    async checkSpam(address: string, messageId: string): Promise<SpamCheck> {
        return (await (await this.request(this.onMessage(address, messageId, 'spam-check'))).json()) as SpamCheck;
    }

    async startPreview(source: Source): Promise<Preview> {
        return 'html' in source ? this.post('/email-previews', source) : this.post(this.onMessage(source.address, source.messageId, 'previews'), {});
    }

    async getPreview(previewId: string): Promise<Preview> {
        return (await (await this.request(`/email-previews/${encodeURIComponent(previewId)}`)).json()) as Preview;
    }

    async getPicture(previewId: string, device: string): Promise<{ data: string; mimeType: string }> {
        const res = await this.request(`/email-previews/${encodeURIComponent(previewId)}/pictures/${encodeURIComponent(device)}`, { headers: { Accept: 'image/*' } });
        return { data: Buffer.from(await res.arrayBuffer()).toString('base64'), mimeType: res.headers.get('content-type') || 'image/jpeg' };
    }

    async startPlacementTest(): Promise<PlacementTest> {
        return this.post('/inbox-placement-tests', {});
    }

    async getPlacementTest(testId: string): Promise<PlacementTest> {
        return (await (await this.request(`/inbox-placement-tests/${encodeURIComponent(testId)}`)).json()) as PlacementTest;
    }

    async listDomains(): Promise<Domain[]> {
        const res = await this.request('/domains');
        return (await res.json()) as Domain[];
    }
}

function explain(status: number, detail: string): string {
    const suffix = detail ? ` Mailsac said: ${detail}` : '';
    if (status === 400 && detail) return detail;
    if ((status === 401 || status === 403) && detail) return `Not allowed (HTTP ${status}): ${detail}`;
    if (status === 401 || status === 403) {
        return `Mailsac rejected the API key (HTTP ${status}). Check MAILSAC_API_KEY; create a key at https://mailsac.com/api-keys.`;
    }
    if (status === 404) return `Not found (HTTP 404). It may not exist, or it was already deleted.${suffix}`;
    if (status === 429) {
        return `Mailsac is limiting requests (HTTP 429): the account may have used its monthly operations, or is sending requests too fast. See https://mailsac.com/pricing.${suffix}`;
    }
    return `Mailsac API error (HTTP ${status}).${suffix}`;
}

/** A unique, lower-case address such as signup-mf3k2a1b-9c41d2@mailsac.com. */
export function uniqueAddress(domain: string, prefix = 'test'): string {
    const clean = prefix.toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^[-.]+|[-.]+$/g, '').slice(0, 30) || 'test';
    return `${clean}-${Date.now().toString(36)}-${randomBytes(3).toString('hex')}@${domain.toLowerCase()}`;
}
