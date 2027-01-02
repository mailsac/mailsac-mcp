import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createServer } from '../dist/server.js';
import { Mailsac, VERSION } from '../dist/mailsac.js';
import { extractCodes, extractLinks, pickActionLink } from '../dist/extract.js';

const ADDRESS = 'signup-abc@mailsac.com';
const MESSAGE = {
    _id: 'm1',
    inbox: ADDRESS,
    subject: 'Confirm your account',
    from: [{ address: 'no-reply@example.com' }],
    received: '2026-09-29T20:00:00.000Z',
    links: ['https://example.com/verify?token=abc'],
    attachments: null,
};
const TEXT = 'Welcome!\nYour verification code is 482913.\nConfirm: https://example.com/verify?token=abc\n' +
    'Unsubscribe: https://example.com/unsubscribe\n© 2026 Example';

const CHECK = { summary: { fix: 1, notes: 0, text: '1 thing to fix' }, findings: [{ level: 'fix', title: '1 broken link', detail: 'It returns 404.', fix: 'Correct it.', apps: [], where: Array.from({ length: 9 }, (_, i) => ({ line: i + 1, code: '<a>' })) }], passed: ['Links'] };
/** Both are done the third time somebody asks. */
const preview = (n) => ({ _id: 'p1', status: n >= 3 ? 'done' : 'running', subject: 'Your order', ready: n >= 3 ? 2 : 0, total: 2, previews: [{ device: 'gmail_web', name: 'Gmail', dark: false, status: n >= 3 ? 'ready' : 'waiting' }, { device: 'iphone_mail_dm', name: 'Apple Mail on iPhone', dark: true, status: n >= 3 ? 'ready' : 'waiting' }] });
const landed = (provider, place, folder = '') => ({ provider, landed: place, folder });
const placement = (n) => ({
    _id: 't1', code: 'abc-1', status: n >= 3 ? 'done' : 'waiting', subject: 'Hi', from: 'shop@acme.example',
    summary: { text: 'Spam at Outlook', reached: 2, spam: 1, missing: 0, waiting: 0, total: 3 },
    results: [landed('Gmail', 'inbox'), landed('Gmail', 'tab', 'Promotions'), landed('Outlook', 'spam')],
    checks: [{ name: 'SPF', ok: true, detail: 'Fine.' }, { name: 'DMARC', ok: false, detail: 'None.', fix: 'Add one.' }], content: CHECK,
});

// The waiting call answers with the message in its nth call, and with 404 before that.
function fakeApi({ arrivesInCall = 1 } = {}) {
    const calls = [];
    let waits = 0;
    const fetchImpl = async (url, init) => {
        calls.push({ url, method: init?.method || 'GET', headers: init?.headers });
        const path = new URL(url).pathname;
        const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
        if (path === `/api/addresses/${encodeURIComponent(ADDRESS)}/messages` && (init?.method || 'GET') === 'GET') {
            return json([MESSAGE]);
        }
        if (path === `/api/addresses/${encodeURIComponent(ADDRESS)}/messages/wait`) {
            api.onWait(Number(new URL(url).searchParams.get('timeout')));
            waits++;
            return waits >= arrivesInCall ? json({ ...MESSAGE, text: TEXT, codes: ['482913'] }) : json({ message: 'No matching email' }, 404);
        }
        if (path === `/api/text/${encodeURIComponent(ADDRESS)}/m1`) return new Response(TEXT, { status: 200 });
        if (path === `/api/addresses/${encodeURIComponent('public@mailsac.com')}/messages` && init?.method === 'DELETE') {
            return json({ message: 'Cannot delete messages for inbox that is not owned by this account' }, 401);
        }
        if (path === `/api/addresses/${encodeURIComponent('public@mailsac.com')}/messages`) return json([{ ...MESSAGE, inbox: 'public@mailsac.com', _id: 'p1' }, { ...MESSAGE, inbox: 'public@mailsac.com', _id: 'p2' }]);
        if (path.startsWith('/api/addresses/') && init?.method === 'DELETE') return json({ ok: true });
        if (path === '/api/domains') return json([{ _id: 'test.example.com' }]);
        if (path === `/api/addresses/${encodeURIComponent('bad@mailsac.com')}/messages`) return json({ message: 'nope' }, 401);
        const method = init?.method || 'GET';
        const body = init?.body ? JSON.parse(init.body) : undefined;
        if (body) calls.at(-1).body = body;
        const route = `${method} ${path}`;
        if (route === 'POST /api/email-checks' || route === `POST /api/addresses/${encodeURIComponent(ADDRESS)}/messages/m1/checks`) return json(CHECK);
        if (route === `GET /api/addresses/${encodeURIComponent(ADDRESS)}/messages/m1/spam-check`) {
            return json({ score: 6.5, text: 'Could land in spam', limited: null, lost: [{ for: 'DKIM', points: 2 }], sender: [{ name: 'DKIM', ok: false, detail: 'No signature.', fix: 'Sign it.' }, { name: 'SPF', ok: true, detail: 'Fine.' }], content: CHECK });
        }
        if (route === 'POST /api/email-previews') return body.html.length < 1000 ? json({ message: 'The HTML needs at least 1,000 characters.' }, 400) : json(preview(0));
        if (route === `POST /api/addresses/${encodeURIComponent(ADDRESS)}/messages/m1/previews`) return json(preview(0));
        if (route === 'GET /api/email-previews/p1') return json(preview(++asked));
        if (route === 'GET /api/email-previews/p1/pictures/gmail_web') return new Response(Buffer.from('picture'), { status: 200, headers: { 'content-type': 'image/png' } });
        if (route === 'POST /api/inbox-placement-tests') return json({ ...placement(0), addresses: ['a@gmail.test', 'placement-1@mailsac.com'] });
        if (route === 'GET /api/inbox-placement-tests/t1') return json(placement(++asked));
        return json({ message: 'not found' }, 404);
    };
    let asked = 0;
    const api = { calls, fetchImpl, onWait: () => {} };
    return api;
}

async function connect(api) {
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    let time = 0;
    api.onWait = (seconds) => { time += seconds * 1000; };
    const server = createServer({
        client: new Mailsac('test-key', 'https://mailsac.test/api', api.fetchImpl),
        defaultDomain: 'mailsac.com',
        now: () => time,
        sleep: async (ms) => { time += ms; },
    });
    await server.connect(serverTransport);
    const client = new Client({ name: 'test', version: '1.0.0' });
    await client.connect(clientTransport);
    return client;
}
const parse = (result) => JSON.parse(result.content[0].text);

test('lists the testing tools', async () => {
    const client = await connect(fakeApi());
    const { tools } = await client.listTools();
    assert.deepEqual(tools.map((t) => t.name).sort(),
        ['check_html', 'check_spam', 'create_test_address', 'delete_emails', 'get_placement_test', 'list_domains', 'list_emails',
            'preview_email', 'read_email', 'start_placement_test', 'view_preview', 'wait_for_email']);
});

test('creates unique public addresses without calling the API', async () => {
    const api = fakeApi();
    const client = await connect(api);
    const a = parse(await client.callTool({ name: 'create_test_address', arguments: { prefix: 'Sign Up!' } }));
    const b = parse(await client.callTool({ name: 'create_test_address', arguments: { prefix: 'Sign Up!' } }));
    assert.match(a.address, /^sign-up-[a-z0-9]+-[a-f0-9]{6}@mailsac\.com$/);
    assert.notEqual(a.address, b.address);
    assert.equal(a.public, true);
    assert.equal(api.calls.length, 0);
    const priv = parse(await client.callTool({ name: 'create_test_address', arguments: { domain: 'Test.Example.com' } }));
    assert.match(priv.address, /@test\.example\.com$/);
    assert.equal(priv.public, false);
});

test('waits for an email and returns the action link and code', async () => {
    const api = fakeApi({ arrivesInCall: 2 });
    const client = await connect(api);
    const result = parse(await client.callTool({ name: 'wait_for_email', arguments: { address: ADDRESS, subjectContains: 'confirm', fromContains: 'example', receivedAfter: '2026-09-29T19:00:00Z', timeoutSeconds: 90 } }));
    const waits = api.calls.map((c) => Object.fromEntries(new URL(c.url).searchParams));
    assert.deepEqual(waits.map((w) => w.timeout), ['50', '40']);
    assert.deepEqual([waits[0].subject, waits[0].from, waits[0].since], ['confirm', 'example', '2026-09-29T19:00:00.000Z']);
    assert.equal(result.actionLink, 'https://example.com/verify?token=abc');
    assert.equal(result.codes[0], '482913');
    assert.ok(!result.codes.includes('2026'));
    assert.equal(result.subject, 'Confirm your account');
});

test('identifies itself on every request', async () => {
    const api = fakeApi();
    const client = await connect(api);
    await client.callTool({ name: 'wait_for_email', arguments: { address: ADDRESS } });
    await client.callTool({ name: 'list_emails', arguments: { address: ADDRESS } });
    assert.equal(api.calls.length, 2);
    for (const call of api.calls) {
        assert.equal(call.headers['Mailsac-Client'], 'mcp');
        assert.equal(call.headers['Mailsac-Key'], 'test-key');
        assert.equal(call.headers['User-Agent'], `mailsac-mcp/${VERSION} (+https://github.com/mailsac/mailsac-mcp)`);
    }
});

test('times out with a helpful message', async () => {
    const api = fakeApi({ arrivesInCall: 1000 });
    const client = await connect(api);
    const result = await client.callTool({ name: 'wait_for_email', arguments: { address: ADDRESS, timeoutSeconds: 10 } });
    assert.equal(api.calls.length, 1);
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, /No matching email reached/);
});

test('says so when receivedAfter is not a date', async () => {
    const api = fakeApi();
    const client = await connect(api);
    const result = await client.callTool({ name: 'wait_for_email', arguments: { address: ADDRESS, receivedAfter: 'yesterday' } });
    assert.match(result.content[0].text, /ISO date-time/);
    assert.equal(api.calls.length, 0);
});

test('explains an API key problem', async () => {
    const client = await connect(fakeApi());
    const result = await client.callTool({ name: 'list_emails', arguments: { address: 'bad@mailsac.com' } });
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, /HTTP 401/);
});

test('deletes one or all emails and lists private domains', async () => {
    const api = fakeApi();
    const client = await connect(api);
    assert.equal(parse(await client.callTool({ name: 'delete_emails', arguments: { address: ADDRESS, messageId: 'm1' } })).deleted, 1);
    assert.equal(parse(await client.callTool({ name: 'delete_emails', arguments: { address: ADDRESS } })).deleted, 'all');
    assert.deepEqual(api.calls.filter((c) => c.method === 'DELETE').map((c) => new URL(c.url).pathname), [
        `/api/addresses/${encodeURIComponent(ADDRESS)}/messages/m1`,
        `/api/addresses/${encodeURIComponent(ADDRESS)}/messages`,
    ]);
    assert.deepEqual(parse(await client.callTool({ name: 'list_domains', arguments: {} })).privateDomains, ['test.example.com']);
});

test('deletes a public inbox message by message', async () => {
    const api = fakeApi();
    const client = await connect(api);
    assert.equal(parse(await client.callTool({ name: 'delete_emails', arguments: { address: 'public@mailsac.com' } })).deleted, 2);
    const noKeyBlame = await client.callTool({ name: 'list_emails', arguments: { address: 'bad@mailsac.com' } });
    assert.match(noKeyBlame.content[0].text, /Not allowed \(HTTP 401\): nope/);
});

test('checks the HTML of an email: pasted, from a file and received', async () => {
    const api = fakeApi();
    const client = await connect(api);
    const pasted = parse(await client.callTool({ name: 'check_html', arguments: { html: '<p>Hi {{name}}</p>', subject: 'Hi', template: true } }));
    assert.equal(pasted.summary, '1 thing to fix');
    assert.equal(pasted.findings[0].where.length, 5);
    assert.deepEqual(api.calls.at(-1).body, { subject: 'Hi', html: '<p>Hi {{name}}</p>', template: true });
    const dir = await mkdtemp(join(tmpdir(), 'mailsac-mcp-'));
    await writeFile(join(dir, 'order.html'), '<p>From a file</p>');
    await writeFile(join(dir, 'secrets.env'), 'KEY=1');
    await client.callTool({ name: 'check_html', arguments: { htmlFile: join(dir, 'order.html') } });
    assert.equal(api.calls.at(-1).body.html, '<p>From a file</p>');
    const sent = api.calls.length;
    const other = await client.callTool({ name: 'check_html', arguments: { htmlFile: join(dir, 'secrets.env') } });
    assert.match(other.content[0].text, /must be an \.html file/);
    assert.match((await client.callTool({ name: 'check_html', arguments: {} })).content[0].text, /Give htmlFile, html/);
    assert.equal(api.calls.length, sent, 'nothing is sent for either');
    await client.callTool({ name: 'check_html', arguments: { address: ADDRESS, messageId: 'm1' } });
    assert.match(api.calls.at(-1).url, /\/messages\/m1\/checks$/);
});

test('scores a received email', async () => {
    const client = await connect(fakeApi());
    const result = parse(await client.callTool({ name: 'check_spam', arguments: { address: ADDRESS, messageId: 'm1' } }));
    assert.equal(result.score, 6.5);
    assert.deepEqual(result.sender[0], { name: 'DKIM', ok: false, detail: 'No signature.', fix: 'Sign it.' });
    assert.equal(result.email.summary, '1 thing to fix');
});

test('waits for the pictures of a preview and shows one', async () => {
    const client = await connect(fakeApi());
    const result = parse(await client.callTool({ name: 'preview_email', arguments: { html: 'x'.repeat(1000), subject: 'Your order' } }));
    assert.deepEqual([result.previewId, result.status, result.ready], ['p1', 'done', '2 of 2 pictures']);
    assert.equal(result.pictures[1].app, 'Apple Mail on iPhone, dark mode');
    const shown = await client.callTool({ name: 'view_preview', arguments: { previewId: 'p1', devices: ['gmail_web'] } });
    assert.deepEqual(shown.content, [{ type: 'text', text: 'gmail_web' }, { type: 'image', data: Buffer.from('picture').toString('base64'), mimeType: 'image/png' }]);
    const short = await client.callTool({ name: 'preview_email', arguments: { html: '<p>short</p>' } });
    assert.equal(short.isError, true);
    assert.equal(short.content[0].text, 'The HTML needs at least 1,000 characters.');
});

test('does not wait longer than asked for a preview', async () => {
    const api = fakeApi();
    const client = await connect(api);
    const result = parse(await client.callTool({ name: 'preview_email', arguments: { address: ADDRESS, messageId: 'm1', waitSeconds: 0 } }));
    assert.equal(result.status, 'running');
    assert.equal(api.calls.length, 2);
});

test('starts an inbox placement test and says where the email landed', async () => {
    const client = await connect(fakeApi());
    assert.deepEqual(parse(await client.callTool({ name: 'start_placement_test', arguments: {} })), { testId: 't1', code: 'abc-1', addresses: ['a@gmail.test', 'placement-1@mailsac.com'] });
    const result = parse(await client.callTool({ name: 'get_placement_test', arguments: { testId: 't1' } }));
    assert.deepEqual(result.providers, { Gmail: { inbox: 1, 'tab Promotions': 1 }, Outlook: { spam: 1 } });
    assert.deepEqual(result.toFix.map((f) => f.name), ['DMARC']);
    assert.equal(result.result, 'Spam at Outlook');
});

test('says until when the email has to be sent, and when the code is missing or has expired', async () => {
    const asked = [];
    const answers = [{ codeMissing: true }, { status: 'expired', summary: { text: 'No email arrived within 15 minutes', reached: 0, spam: 0, missing: 0, waiting: 3, total: 3 } }];
    const fetchImpl = async (url, init) => {
        asked.push(init?.method || 'GET');
        const more = init?.method === 'POST' ? { addresses: ['a@gmail.test'], expires: '2027-01-02T12:15:00.000Z' } : answers.shift();
        return new Response(JSON.stringify({ ...placement(0), ...more }), { status: 200, headers: { 'content-type': 'application/json' } });
    };
    const client = await connect({ fetchImpl });
    assert.equal(parse(await client.callTool({ name: 'start_placement_test', arguments: {} })).sendBefore, '2027-01-02T12:15:00.000Z');
    const look = async () => parse(await client.callTool({ name: 'get_placement_test', arguments: { testId: 't1', waitSeconds: 0 } }));
    assert.match((await look()).result, /without the code/);
    const over = await look();
    assert.deepEqual([over.status, over.result], ['expired', 'No email arrived within 15 minutes']);
    assert.match(over.next, /not used up/);
});

test('extracts links and codes from typical emails', () => {
    assert.deepEqual(extractCodes('Your one-time code: 004512.\nOrder #123456 shipped'), ['004512']);
    assert.deepEqual(extractCodes('Total $1234.50 on 12.10.2026'), []);
    assert.deepEqual(extractCodes('Use code ABC-123 to sign in'), ['ABC-123']);
    assert.deepEqual(extractCodes('Call 555-1234 or visit in 2026'), []);
    const links = extractLinks('Reset: https://app.test/reset?t=1. Privacy https://app.test/privacy');
    assert.deepEqual(links, ['https://app.test/reset?t=1', 'https://app.test/privacy']);
    assert.equal(pickActionLink(links), 'https://app.test/reset?t=1');
    assert.equal(pickActionLink(['https://app.test/about']), null);
});
